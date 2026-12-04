'use strict';

/**
 * Auditoría de cómo quedaron GUARDADOS los pagos (recibos y sus conceptos).
 *
 * Responde: ¿algún recibo guardó servicios, alquiler, IVA o punitorios de más? ¿la plata
 * del mes y la de la Deuda cuadran entre sí? Lo usan `scripts/audit-pagos.js` (sobre una
 * copia de producción) y los tests de integración (después de cada paso de cada escenario).
 *
 * Es de SOLO LECTURA: `computeRecordLiveFigures` y `calculateDebtPunitory(..., skipUpdate)`
 * no escriben.
 *
 * Cómo guarda el motor (paymentTransactionService.registerPaymentCore / debtService.payDebt):
 *   - servicios: un concepto por servicio, con `type = conceptType.name` (AGUA, EXPENSAS...)
 *   - DESCUENTO/BONIFICACION y A_FAVOR: renglones INFORMATIVOS en negativo (no son plata)
 *   - pagos de deuda: ALQUILER_DEUDA y SERVICIOS_DEUDA (servicios + IVA juntos)
 *   - el resto: ALQUILER, MULTA_RESCISION, IVA, PUNITORIOS, SOBREPAGO
 */

const TOL = 1; // misma tolerancia que el motor para dar un mes por pagado
const round2 = (n) => Math.round((n || 0) * 100) / 100;
const RENT_TYPES = new Set(['ALQUILER', 'ALQUILER_DEUDA', 'MULTA_RESCISION']);
const DISCOUNT_CATS = new Set(['DESCUENTO', 'BONIFICACION']);

/** Fecha local (yyyy-mm-dd) de un pago; los recibos se guardan a mediodía. */
const dayKey = (d) => {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};
/** DebtPayment.paymentDate se guarda a medianoche UTC (parseLocalDate en un server UTC). */
const utcDayKey = (d) => new Date(d).toISOString().slice(0, 10);

/**
 * Clasifica cada concepto de un recibo según los servicios del registro.
 * @returns {{ cash: number, rent: number, svc: Object<string,number>, svcDeuda: number,
 *             iva: number, pun: number, sobre: number, info: number, unknown: Object<string,number> }}
 */
const classifyConcepts = (concepts, servicesByName) => {
  const out = { cash: 0, rent: 0, svc: {}, svcDeuda: 0, iva: 0, pun: 0, sobre: 0, info: 0, unknown: {} };
  for (const c of concepts || []) {
    const amt = c.amount || 0;
    const svc = servicesByName.get(c.type);
    if (c.type === 'A_FAVOR' || (svc && DISCOUNT_CATS.has(svc.category)) || c.type === 'DESCUENTO' || c.type === 'BONIFICACION') {
      out.info += amt;
      continue;
    }
    out.cash += amt;
    if (svc && c.type === 'MULTA_RESCISION') {
      // Hay un SERVICIO que se llama igual que el concepto de la multa del mes de
      // rescisión: primero cubre el servicio, el resto es la multa (alquiler).
      const room = Math.max((svc.amount || 0) - (out.svc[c.type] || 0), 0);
      const toSvc = Math.min(room, amt);
      out.svc[c.type] = (out.svc[c.type] || 0) + toSvc;
      out.rent += amt - toSvc;
    } else if (RENT_TYPES.has(c.type)) out.rent += amt;
    else if (c.type === 'IVA') out.iva += amt;
    else if (c.type === 'PUNITORIOS') out.pun += amt;
    else if (c.type === 'SOBREPAGO') out.sobre += amt;
    else if (c.type === 'SERVICIOS_DEUDA') out.svcDeuda += amt;
    else if (svc) out.svc[c.type] = (out.svc[c.type] || 0) + amt;
    else out.unknown[c.type] = (out.unknown[c.type] || 0) + amt; // servicio ya borrado del mes
  }
  return out;
};

/**
 * Audita UN mes (MonthlyRecord) con sus recibos, servicios y Deuda.
 *
 * @param {object} record  con `services[{amount, conceptType{name,category}}]`,
 *                         `transactions[{id, amount, paymentDate, createdAt, punitoryAmount, punitoryForgiven, concepts[]}]`,
 *                         `debt` (con `payments[]`) o null
 * @param {object} live    salida de `computeRecordLiveFigures` (Control Mensual) o null
 * @returns {Array<{code, msg, monto}>}
 */
const auditRecord = (record, live = null) => {
  const issues = [];
  const add = (code, msg, monto) => issues.push({ code, msg, monto: round2(monto) });

  const servicesByName = new Map();
  let grossSvc = 0;
  let discount = 0;
  for (const s of record.services || []) {
    const name = s.conceptType?.name || 'SERVICIO';
    const category = s.conceptType?.category;
    const prev = servicesByName.get(name);
    servicesByName.set(name, { category, amount: (prev?.amount || 0) + (s.amount || 0) });
    if (DISCOUNT_CATS.has(category)) discount += Math.abs(s.amount || 0);
    else grossSvc += s.amount || 0;
  }
  const iva = record.includeIva ? round2((record.rentAmount || 0) * 0.21) : 0;
  const rent = record.rentAmount || 0;
  const netCharges = round2(rent + grossSvc + iva - discount);

  const txs = [...(record.transactions || [])].sort(
    (a, b) => (new Date(a.paymentDate) - new Date(b.paymentDate)) || (new Date(a.createdAt) - new Date(b.createdAt)),
  );

  // A1 — cada recibo: los conceptos de plata suman lo que entró.
  const tot = { cash: 0, rent: 0, svc: {}, svcDeuda: 0, iva: 0, pun: 0, sobre: 0, unknown: {} };
  for (const t of txs) {
    const c = classifyConcepts(t.concepts, servicesByName);
    if (Math.abs(c.cash - (t.amount || 0)) > 0.02) {
      add('A1', `recibo ${dayKey(t.paymentDate)} de $${t.amount}: sus conceptos suman $${round2(c.cash)}`, c.cash - t.amount);
    }
    tot.cash += c.cash; tot.rent += c.rent; tot.svcDeuda += c.svcDeuda; tot.iva += c.iva; tot.pun += c.pun; tot.sobre += c.sobre;
    for (const [k, v] of Object.entries(c.svc)) tot.svc[k] = (tot.svc[k] || 0) + v;
    for (const [k, v] of Object.entries(c.unknown)) tot.unknown[k] = (tot.unknown[k] || 0) + v;
  }

  // A2 — nada se cobra por encima de lo que se debía.
  if (tot.rent > rent + TOL) add('A2', `alquiler cobrado $${round2(tot.rent)} > alquiler $${rent}`, tot.rent - rent);
  for (const [name, paid] of Object.entries(tot.svc)) {
    const owed = servicesByName.get(name)?.amount || 0;
    if (paid > owed + TOL) add('A2', `servicio ${name} cobrado $${round2(paid)} > cargado $${owed}`, paid - owed);
  }
  for (const [name, paid] of Object.entries(tot.unknown)) {
    if (Math.abs(paid) > TOL) add('A2', `cobrado $${round2(paid)} por "${name}", que ya no está cargado en el mes`, paid);
  }
  const svcIvaPaid = round2(Object.values(tot.svc).reduce((s, v) => s + v, 0) + tot.svcDeuda + tot.iva);
  if (svcIvaPaid > grossSvc + iva + TOL) {
    add('A2', `servicios+IVA cobrados $${svcIvaPaid} > cargados $${round2(grossSvc + iva)}`, svcIvaPaid - grossSvc - iva);
  }
  const chargesPaid = round2(tot.rent + svcIvaPaid);
  if (chargesPaid > netCharges + TOL) {
    add('A2', `cargos cobrados $${chargesPaid} > cargos del mes $${netCharges}`, chargesPaid - netCharges);
  }

  // A3 — amountPaid del mes = suma de sus recibos.
  const sumTx = round2(txs.reduce((s, t) => s + (t.amount || 0), 0));
  if (Math.abs(sumTx - (record.amountPaid || 0)) > 0.02) {
    add('A3', `amountPaid $${record.amountPaid} ≠ suma de recibos $${sumTx}`, (record.amountPaid || 0) - sumTx);
  }

  // A4/A5 — la Deuda y sus recibos espejo cuadran.
  const debt = record.debt;
  if (debt) {
    const dps = debt.payments || [];
    const sumDp = round2(dps.reduce((s, p) => s + (p.amount || 0), 0));
    const mirrors = txs.filter((t) => new Date(t.createdAt) >= new Date(debt.createdAt));
    const sumMirror = round2(mirrors.reduce((s, t) => s + (t.amount || 0), 0));
    if (Math.abs(sumDp - (debt.amountPaid || 0)) > 0.02) {
      add('A4', `debt.amountPaid $${debt.amountPaid} ≠ suma de pagos de deuda $${sumDp}`, (debt.amountPaid || 0) - sumDp);
    }
    if (Math.abs(sumMirror - sumDp) > 0.02) {
      add('A4', `pagos de deuda $${sumDp} ≠ recibos espejo en el mes $${sumMirror}`, sumMirror - sumDp);
    }
    const pool = mirrors.map((t) => ({ day: dayKey(t.paymentDate), amount: round2(t.amount), used: false }));
    for (const p of dps) {
      const day = utcDayKey(p.paymentDate);
      const m = pool.find((x) => !x.used && x.amount === round2(p.amount) && x.day === day);
      if (m) m.used = true;
      else add('A5', `pago de deuda ${day} $${p.amount} sin recibo espejo`, p.amount);
    }
    for (const x of pool) if (!x.used) add('A5', `recibo ${x.day} $${x.amount} posterior a la Deuda sin pago de deuda`, x.amount);
  }

  // A6 — mes saldado: los cargos tienen que haber quedado cubiertos por conceptos de cargos
  // (alquiler, servicios, IVA) más el saldo a favor aplicado. Si falta, esa plata se guardó con
  // otra etiqueta (SOBREPAGO, PUNITORIOS). Un crédito que sobra no es error: se arrastra.
  // Las deudas condonadas (PAID sin pagos) y los saldos condonados se saltean.
  const credit = Math.max(record.previousBalance || 0, 0);
  const settled = debt ? debt.status === 'PAID' : record.status === 'COMPLETE';
  const forgiven = (record.balanceForgiven || 0) > 0 || (debt && debt.status === 'PAID' && (debt.amountPaid || 0) === 0);
  if (settled && !forgiven) {
    const missing = round2(netCharges - chargesPaid - credit);
    if (missing > TOL) {
      let causa = '';
      if (iva > 0 && Math.abs(missing - iva) <= TOL + 0.5 && tot.sobre >= iva - TOL) causa = ' — el IVA quedó guardado como SOBREPAGO';
      else if (tot.sobre >= missing - TOL) causa = ' — esa plata quedó guardada como SOBREPAGO';
      else if (tot.pun >= missing - TOL) causa = ' — esa plata quedó guardada como PUNITORIOS';
      add('A6', `mes saldado: faltan $${missing} de cargos sin concepto (cargos $${netCharges}, cubiertos $${chargesPaid} + saldo a favor $${round2(credit)})${causa}`, missing);
    }
  }
  if (live && tot.sobre > Math.max(live.balanceReal || 0, 0) + TOL) {
    add('A6', `sobrepago guardado $${round2(tot.sobre)} > saldo a favor real $${round2(Math.max(live.balanceReal || 0, 0))}`, tot.sobre - Math.max(live.balanceReal || 0, 0));
  }

  // Causa probable de un A2 de servicios: el servicio se cargó DESPUÉS del primer pago.
  const firstTxAt = txs.length ? Math.min(...txs.map((t) => new Date(t.createdAt).getTime())) : null;
  if (firstTxAt) {
    for (const sv of record.services || []) {
      if (sv.createdAt && new Date(sv.createdAt).getTime() > firstTxAt && !DISCOUNT_CATS.has(sv.conceptType?.category)) {
        const name = sv.conceptType?.name;
        const paidSvc = tot.svc[name] || 0;
        // El saldo a favor del mes anterior cubre servicios primero (regla del cobro).
        if (paidSvc + credit + TOL < sv.amount && record.status === 'COMPLETE') {
          add('A9', `servicio ${name} ($${sv.amount}) cargado después del primer pago y cobrado sólo $${round2(paidSvc)} con su nombre`, sv.amount - paidSvc);
        }
      }
    }
  }

  // A7 — mismo día con mora en más de un recibo del mes (no espejos): posible mora
  // congelada cobrada dos veces (el motor elige el "último pago" sólo por fecha).
  const byDay = new Map();
  for (const t of txs) {
    if (debt && new Date(t.createdAt) >= new Date(debt.createdAt)) continue;
    const k = dayKey(t.paymentDate);
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k).push(t);
  }
  for (const [day, list] of byDay) {
    const withPun = list.filter((t) => (t.concepts || []).some((c) => c.type === 'PUNITORIOS' && c.amount > 0));
    if (withPun.length > 1) {
      // Varios recibos del mismo día pueden repartirse la mora; es doble cobro sólo si entre
      // todos cobran más que la mora adeudada ese día (el `punitoryAmount` más alto de ellos).
      const cobrada = withPun.reduce((acc, t) => acc + t.concepts.filter((c) => c.type === 'PUNITORIOS').reduce((a, c) => a + c.amount, 0), 0);
      const adeudada = Math.max(...withPun.map((t) => t.punitoryAmount || 0));
      if (cobrada > adeudada + TOL) add('A7', `${withPun.length} recibos el ${day} cobran mora $${round2(cobrada)} > mora adeudada ese día $${adeudada}`, cobrada - adeudada);
    }
  }

  // A8 — en un pago del mes (no espejo), la mora cobrada no supera la mora adeudada a esa fecha.
  for (const t of txs) {
    if (debt && new Date(t.createdAt) >= new Date(debt.createdAt)) continue;
    const pun = (t.concepts || []).filter((c) => c.type === 'PUNITORIOS').reduce((s, c) => s + c.amount, 0);
    if (pun > (t.punitoryAmount || 0) + 0.02) {
      add('A8', `recibo ${dayKey(t.paymentDate)} cobra mora $${round2(pun)} > mora adeudada al pagar $${t.punitoryAmount}`, pun - (t.punitoryAmount || 0));
    }
  }

  return issues;
};

const RECORD_INCLUDE = {
  services: { include: { conceptType: { select: { name: true, category: true } } } },
  transactions: { include: { concepts: true }, orderBy: { createdAt: 'asc' } },
  debt: { include: { payments: { orderBy: { createdAt: 'asc' } } } },
  contract: {
    include: {
      tenant: { select: { name: true } },
      contractTenants: { include: { tenant: { select: { name: true } } }, orderBy: { isPrimary: 'desc' } },
      property: { select: { address: true } },
    },
  },
  group: { select: { name: true } },
};

/**
 * Audita todos los meses con plata o con Deuda (de un grupo o de toda la base).
 * @returns {Promise<Array<{group, contrato, periodo, recordId, issues}>>}
 */
const auditPagos = async (prisma, { groupId = null, withLive = true } = {}) => {
  const { computeRecordLiveFigures } = require('../services/monthlyRecordService');
  const { getHolidaysForYear } = require('./punitory');
  const where = {
    ...(groupId ? { groupId } : {}),
    OR: [{ transactions: { some: {} } }, { debt: { isNot: null } }],
  };
  const records = await prisma.monthlyRecord.findMany({
    where, include: RECORD_INCLUDE, orderBy: [{ periodYear: 'asc' }, { periodMonth: 'asc' }],
  });
  const holidaysByYear = new Map();
  const out = [];
  for (const r of records) {
    let live = null;
    if (withLive) {
      if (!holidaysByYear.has(r.periodYear)) holidaysByYear.set(r.periodYear, await getHolidaysForYear(r.periodYear));
      try {
        live = await computeRecordLiveFigures(r, r.contract, holidaysByYear.get(r.periodYear));
      } catch (e) {
        live = null;
      }
    }
    const issues = auditRecord(r, live);
    if (issues.length) {
      const tenant = r.contract?.contractTenants?.map((ct) => ct.tenant.name).join(' / ') || r.contract?.tenant?.name || '';
      out.push({
        group: r.group?.name,
        contrato: `${r.contract?.property?.address || r.contractId} (${tenant})`.trim(),
        periodo: `${r.periodMonth}/${r.periodYear}`,
        recordId: r.id,
        issues,
      });
    }
  }
  return out;
};

module.exports = { auditRecord, auditPagos, classifyConcepts, dayKey };
