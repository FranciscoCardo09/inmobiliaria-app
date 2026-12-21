'use strict';

/**
 * LIQUIDACIÓN POR FECHA DE PAGO (diseño confirmado por el usuario 2026-12-04).
 *
 * La Liquidación del mes M muestra LO QUE SE PAGÓ EN M: los recibos con `paymentDate` en M.
 * Excepción (usuario, 2026-12-16): un pago ADELANTADO va al mes que paga (el 30/11 paga
 * diciembre → Liquidación de diciembre, con su fecha real). Ver `mesLiquidacion`.
 * La pestaña Pagos sigue estrictamente por fecha (`monthRange`): puede diferir por los adelantos.
 * Cada peso aparece en un solo mes.
 *
 * Por contrato:
 *   - "Pagos de <M>": la lista de pagos (efectivo del mismo día junto, cada transferencia
 *     aparte, como la ve el inquilino en la app) y lo pagado AGRUPADO POR MES DE ORIGEN
 *     (Septiembre: renglones / Octubre: renglones...). Los renglones salen de los conceptos
 *     reales de los recibos; Σ renglones de cada mes = efectivo recibido para ese mes.
 *   - Saldo a favor: en el mes en que SE GENERA, línea chica debajo del total ("Saldo a favor
 *     $X"); en el mes en que SE APLICA, renglón del detalle "Saldo a favor −$X" (el renglón
 *     del concepto que cubrió muestra el total).
 *   - "Deudas": TODOS los meses que debe hasta M inclusive, aunque no haya pagado nada, con
 *     el mismo "Debe" que Control Mensual (`computeRecordLiveFigures` / `calculateDebtPunitory`).
 *   - Honorarios sobre alquiler + punitorios cubiertos en el mes (efectivo + saldo a favor
 *     aplicado). DESCUENTO resta la base, BONIFICACION no (regla 2026-08-17).
 */

const prisma = require('../lib/prisma');
const { round2, debtDelinquencyDays, getHolidaysForYear, computeLiveRecordPunitory } = require('../utils/punitory');
const { computeCoverage, applyCascade, RENT_TYPES, DISCOUNT_CATS } = require('../utils/paymentCoverage');
const { formatServiceLabel } = require('../utils/serviceLabel');
const { numeroATexto } = require('../utils/helpers');
const { getTodayLocalString } = require('../utils/dateUtils');
const { contractMonthOfRecord } = require('../utils/contractMonth');

const MONTH_NAMES = ['', 'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
const CATEGORIA_QUE_RESTA_HONORARIOS = 'DESCUENTO';
const monthKey = (m, y) => y * 12 + m;
const prevMonth = (m, y) => (m === 1 ? [12, y - 1] : [m - 1, y]);

/** Rango local [día 1 00:00, último día 23:59:59] del mes (los recibos se guardan a mediodía). */
const monthRange = (month, year) => ({
  gte: new Date(year, month - 1, 1, 0, 0, 0),
  lte: new Date(year, month, 0, 23, 59, 59, 999),
});

/**
 * Mes de la Liquidación en el que sale un recibo: el más tardío entre el de su fecha de pago y
 * el mes que paga. Un atraso sale cuando se cobra; un adelanto, en el mes que adelanta.
 */
const mesLiquidacion = (paymentDate, periodMonth, periodYear) => {
  const f = new Date(paymentDate);
  const month = f.getMonth() + 1; const year = f.getFullYear();
  return monthKey(periodMonth, periodYear) > monthKey(month, year)
    ? { month: periodMonth, year: periodYear }
    : { month, year };
};

/** La regla de `mesLiquidacion` como filtro de PaymentTransaction. */
const liquidacionWhere = (month, year) => {
  const fecha = monthRange(month, year);
  return {
    OR: [
      // Pagado en el mes, de este mes o de uno anterior.
      {
        paymentDate: fecha,
        monthlyRecord: { OR: [{ periodYear: { lt: year } }, { periodYear: year, periodMonth: { lte: month } }] },
      },
      // Pagado antes, por adelantado, para este mes.
      { paymentDate: { lt: fecha.gte }, monthlyRecord: { periodYear: year, periodMonth: month } },
    ],
  };
};

const contractWhere = (groupId, { contractIds, propertyIds, ownerId } = {}) => {
  // Igual que antes: un contrato RENOVADO sigue siendo dueño de sus meses (M-26); uno
  // rescindido sin renovar también tiene que aparecer si debe o pagó algo.
  const w = { groupId };
  if (contractIds && contractIds.length) w.id = { in: contractIds };
  else if (propertyIds && propertyIds.length) w.propertyId = { in: propertyIds };
  if (ownerId) { w.property = { ownerId }; w.contractType = 'INQUILINO'; }
  return w;
};

/**
 * Pagos (recibos) que salen en la Liquidación del mes (`mesLiquidacion`).
 * @returns {Promise<Array>} PaymentTransaction con conceptos y su mes de origen
 */
const getPagosDelMes = async (groupId, month, year, filters = {}) => {
  // En AND: `where.OR` es de la búsqueda y `where.monthlyRecord` de los filtros.
  const where = { groupId, AND: [liquidacionWhere(Number(month), Number(year))] };
  const mr = {};
  if (filters.contractIds?.length) mr.contractId = { in: filters.contractIds };
  if (filters.contractId) mr.contractId = filters.contractId;
  const contract = {};
  if (filters.propertyIds?.length) contract.propertyId = { in: filters.propertyIds };
  if (filters.ownerId) { contract.property = { ownerId: filters.ownerId }; contract.contractType = 'INQUILINO'; }
  if (filters.tenantId) {
    contract.OR = [{ tenantId: filters.tenantId }, { contractTenants: { some: { tenantId: filters.tenantId } } }];
  }
  if (filters.categoryId) contract.property = { ...(contract.property || {}), categoryId: filters.categoryId };
  if (Object.keys(contract).length) mr.contract = contract;
  if (Object.keys(mr).length) where.monthlyRecord = mr;
  if (filters.paymentMethod) where.paymentMethod = filters.paymentMethod;
  if (filters.search) {
    const s = filters.search;
    where.OR = [
      { receiptNumber: { contains: s, mode: 'insensitive' } },
      { monthlyRecord: { contract: { tenant: { name: { contains: s, mode: 'insensitive' } } } } },
      { monthlyRecord: { contract: { contractTenants: { some: { tenant: { name: { contains: s, mode: 'insensitive' } } } } } } },
      { monthlyRecord: { contract: { property: { address: { contains: s, mode: 'insensitive' } } } } },
    ];
  }
  return prisma.paymentTransaction.findMany({
    where,
    include: {
      concepts: { orderBy: { createdAt: 'asc' } },
      monthlyRecord: {
        include: {
          services: { include: { conceptType: true } },
          transactions: { include: { concepts: true }, orderBy: [{ paymentDate: 'asc' }, { createdAt: 'asc' }] },
          debt: { include: { payments: { orderBy: { createdAt: 'asc' } } } },
          contract: {
            include: {
              tenant: { select: { id: true, name: true, dni: true } },
              contractTenants: { include: { tenant: { select: { id: true, name: true, dni: true } } }, orderBy: { isPrimary: 'desc' } },
              property: { select: { id: true, address: true, category: true } },
            },
          },
        },
      },
    },
    orderBy: [{ paymentDate: 'asc' }, { createdAt: 'asc' }],
  });
};

/** "Alquiler", con el ajuste si ese mes de contrato tuvo uno ("Alquiler (ajuste 6,72%)"). */
const alquilerLabel = (contract, record) => {
  const aj = (contract.rentHistory || []).find(
    (h) => h.effectiveFromMonth === record.monthNumber && h.reason !== 'INICIAL' && h.adjustmentPercent != null,
  );
  if (!aj) return 'Alquiler';
  return `Alquiler (ajuste ${aj.adjustmentPercent.toLocaleString('es-AR', { maximumFractionDigits: 2 })}%)`;
};

/** Días de mora del renglón de punitorios de un recibo. */
const diasDeMora = (tx, concept, record) => {
  const m = /(\d+)\s*d[ií]a/.exec(concept.description || '');
  if (m) return parseInt(m[1], 10);
  if (record.debt) return debtDelinquencyDays(record.debt, tx.paymentDate);
  return record.punitoryDays || 0;
};

/**
 * Lo pagado EN EL MES para UN mes de origen (un MonthlyRecord), en renglones para el inquilino.
 * @param {object} record     MonthlyRecord con services, transactions (todas), debt
 * @param {Array}  monthTxs   recibos de ese record que salen en el mes del reporte (incluye adelantos)
 * @param {object} contract   para el ajuste del alquiler (rentHistory)
 */
const buildPagadoDelMes = (record, monthTxs, contract, monthStart) => {
  const iva = record.includeIva ? round2((record.rentAmount || 0) * 0.21) : 0;
  const allTxs = record.transactions || [];
  const monthIds = new Set(monthTxs.map((t) => t.id));
  const priorTxs = allTxs.filter((t) => !monthIds.has(t.id) && new Date(t.paymentDate) < monthStart);
  const before = computeCoverage(record, priorTxs, { iva });
  const remBefore = {
    services: before.remaining.services.map((s) => ({ ...s })),
    rent: before.remaining.rent,
    iva: before.remaining.iva,
  };

  const lines = new Map(); // clave → { concepto, importe, tipo, orden, dias }
  const addLine = (key, concepto, importe, tipo, orden, extra = {}) => {
    if (Math.abs(importe) < 0.005) return;
    const l = lines.get(key) || { concepto, importe: 0, tipo, orden, ...extra };
    l.importe = round2(l.importe + importe);
    if (extra.dias != null) l.dias = Math.max(l.dias || 0, extra.dias);
    lines.set(key, l);
  };
  const svcLabel = (name) => {
    const sv = (record.services || []).find((s) => s.conceptType?.name === name);
    const cat = sv?.conceptType?.category;
    const base = sv ? formatServiceLabel(sv) : name;
    if (cat === 'IMPUESTO' || cat === 'SERVICIO') {
      const [pm, py] = prevMonth(record.periodMonth, record.periodYear);
      return `${base} (período ${MONTH_NAMES[pm]} ${py})`;
    }
    return base;
  };
  const ajuste = (contract.rentHistory || []).find(
    (h) => h.effectiveFromMonth === record.monthNumber && h.reason !== 'INICIAL' && h.adjustmentPercent != null,
  );
  const rentLabel = (type) => {
    if (type === 'MULTA_RESCISION') return 'Multa por rescisión';
    if (ajuste) {
      const pct = ajuste.adjustmentPercent.toLocaleString('es-AR', { maximumFractionDigits: 2 });
      return `Alquiler (ajuste ${pct}%)`;
    }
    return 'Alquiler';
  };
  const serviceNames = new Set((record.services || []).filter((s) => !DISCOUNT_CATS.has(s.conceptType?.category)).map((s) => s.conceptType?.name));
  const discountNames = new Set((record.services || []).filter((s) => DISCOUNT_CATS.has(s.conceptType?.category)).map((s) => s.conceptType?.name));

  let cash = 0;
  let sobrepago = 0;
  let creditApplied = 0;
  const cobrado = { alquiler: 0, servicios: 0, iva: 0, punitorios: 0, bonificacion: 0, descuento: 0 };

  // ¿En qué recibo (de todos) aparecen por primera vez los descuentos? Se muestran una vez.
  const firstDiscountTx = allTxs.find((t) => (t.concepts || []).some((c) => discountNames.has(c.type) || c.type === 'DESCUENTO' || c.type === 'BONIFICACION'));
  // Saldo a favor de la Deuda (`appliedCredit`): se muestra una sola vez, en el primer recibo
  // espejo, si ningún recibo previo al cierre ya lo había aplicado (A_FAVOR negativo).
  const debt = record.debt;
  const preCloseCredit = debt
    ? allTxs.some((t) => new Date(t.createdAt) < new Date(debt.createdAt) && (t.concepts || []).some((c) => c.type === 'A_FAVOR' && c.amount < 0))
    : true;
  const firstMirror = debt
    ? allTxs.filter((t) => new Date(t.createdAt) >= new Date(debt.createdAt)).sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))[0]
    : null;

  for (const t of monthTxs) {
    cash = round2(cash + (t.amount || 0));
    for (const c of t.concepts || []) {
      const amt = c.amount || 0;
      if (c.type === 'A_FAVOR') { if (amt < 0) creditApplied = round2(creditApplied - amt); continue; }
      if (discountNames.has(c.type) || c.type === 'DESCUENTO' || c.type === 'BONIFICACION') {
        if (firstDiscountTx && firstDiscountTx.id === t.id) {
          const sv = (record.services || []).find((s) => s.conceptType?.name === c.type);
          const cat = sv?.conceptType?.category || c.type;
          addLine(`desc:${c.type}`, sv ? formatServiceLabel(sv) : c.description || c.type, amt, 'DESCUENTO', 3);
          // El alquiler del recibo viene NETO del descuento: se muestra bruto + la línea negativa.
          addLine('rent', rentLabel('ALQUILER'), -amt, 'ALQUILER', 1);
          if (cat === CATEGORIA_QUE_RESTA_HONORARIOS) cobrado.descuento = round2(cobrado.descuento - amt);
        }
        continue;
      }
      if (c.type === 'SOBREPAGO') { sobrepago = round2(sobrepago + amt); continue; }
      if (c.type === 'MULTA_RESCISION' && serviceNames.has(c.type)) {
        addLine(`svc:${c.type}`, svcLabel(c.type), amt, 'SERVICIO', 2); cobrado.servicios += amt; continue;
      }
      if (RENT_TYPES.has(c.type)) {
        addLine(c.type === 'MULTA_RESCISION' ? 'multa' : 'rent', rentLabel(c.type), amt, 'ALQUILER', 1);
        cobrado.alquiler += amt; continue;
      }
      if (c.type === 'IVA') { addLine('iva', 'IVA 21%', amt, 'IVA', 4); cobrado.iva += amt; continue; }
      if (c.type === 'PUNITORIOS') {
        if (t.punitoryForgiven) continue;
        addLine('pun', 'Punitorios', amt, 'PUNITORIOS', 5, { dias: diasDeMora(t, c, record) });
        cobrado.punitorios += amt; continue;
      }
      if (c.type === 'SERVICIOS_DEUDA') {
        // "Servicios + IVA" de un pago de deuda: se itemiza con el MISMO reparto que el motor
        // (servicios en orden → IVA) sobre lo que faltaba antes de este mes.
        let left = amt;
        for (const sv of remBefore.services) {
          const a = round2(Math.min(left, sv.amount));
          if (a > 0) { addLine(`svc:${sv.name}`, svcLabel(sv.name), a, 'SERVICIO', 2); sv.amount = round2(sv.amount - a); left = round2(left - a); cobrado.servicios += a; }
        }
        const a = round2(Math.min(left, remBefore.iva));
        if (a > 0) { addLine('iva', 'IVA 21%', a, 'IVA', 4); remBefore.iva = round2(remBefore.iva - a); left = round2(left - a); cobrado.iva += a; }
        if (left > 0.005) { addLine('svc:otros', 'Servicios', left, 'SERVICIO', 2); cobrado.servicios += left; }
        continue;
      }
      addLine(`svc:${c.type}`, svcLabel(c.type), amt, 'SERVICIO', 2);
      cobrado.servicios += amt;
    }
    if (debt && firstMirror && firstMirror.id === t.id && !preCloseCredit && (debt.appliedCredit || 0) > 0) {
      creditApplied = round2(creditApplied + debt.appliedCredit);
    }
  }

  // El saldo a favor aplicado en este mes: se suma al concepto que cubrió (mismo orden que el
  // cobro: servicios → alquiler → IVA → punitorios) y se muestra como renglón negativo.
  if (creditApplied > 0.005) {
    // Sin los SOBREPAGO: ese excedente se va como saldo a favor, no cubre cargos de este mes.
    const upToNow = allTxs
      .filter((t) => monthIds.has(t.id) || new Date(t.paymentDate) < monthStart)
      .map((t) => ({ ...t, concepts: (t.concepts || []).filter((c) => c.type !== 'SOBREPAGO') }));
    const after = computeCoverage(record, upToNow, { iva });
    const rem = { services: after.remaining.services.map((s) => ({ ...s })), rent: after.remaining.rent, iva: after.remaining.iva };
    const { applied, left } = applyCascade(rem, creditApplied);
    applied.services.forEach((a, i) => { if (a > 0) { addLine(`svc:${rem.services[i].name}`, svcLabel(rem.services[i].name), a, 'SERVICIO', 2); cobrado.servicios += a; } });
    if (applied.rent > 0) { addLine('rent', rentLabel('ALQUILER'), applied.rent, 'ALQUILER', 1); cobrado.alquiler += applied.rent; }
    if (applied.iva > 0) { addLine('iva', 'IVA 21%', applied.iva, 'IVA', 4); cobrado.iva += applied.iva; }
    if (left > 0.005) { addLine('pun', 'Punitorios', left, 'PUNITORIOS', 5); cobrado.punitorios += left; }
    addLine('credito', 'Saldo a favor', -creditApplied, 'SALDO_A_FAVOR', 6);
  }

  // BONIFICACION no resta la base de honorarios (regla 2026-08-17): se devuelve a la base en
  // proporción al alquiler efectivamente cubierto este mes (con un pago parcial, la parte
  // proporcional; con el alquiler completo, la bonificación entera). El DESCUENTO sí resta.
  let bonifTotal = 0; let descTotal = 0;
  for (const sv of record.services || []) {
    const cat = sv.conceptType?.category;
    if (cat === 'BONIFICACION') bonifTotal += Math.abs(sv.amount || 0);
    else if (cat === 'DESCUENTO') descTotal += Math.abs(sv.amount || 0);
  }
  const rentNet = (record.rentAmount || 0) - bonifTotal - descTotal;
  if (bonifTotal > 0 && rentNet > 0) cobrado.bonificacion = round2(bonifTotal * Math.min(cobrado.alquiler / rentNet, 1));

  const renglones = [...lines.values()]
    .sort((a, b) => a.orden - b.orden)
    .map(({ orden, ...l }) => (l.tipo === 'PUNITORIOS' && l.dias ? { ...l, concepto: `Punitorios (${l.dias} días)` } : l));
  for (const k of Object.keys(cobrado)) cobrado[k] = round2(cobrado[k]);
  return { renglones, cash: round2(cash), sobrepago: round2(sobrepago), creditApplied, cobrado };
};

/**
 * Un mes que debe, con el MISMO "Debe" que Control Mensual.
 * @returns {null | { periodMonth, periodYear, periodLabel, esDeuda, renglones, debe, dias }}
 */
/**
 * El saldo a favor ya se mostró en un recibo (se aplica en el primer pago): en el bloque de
 * Deudas se descuenta de los renglones en el orden del cobro, sin repetir la línea.
 */
const netCreditSilently = (lines, amount) => {
  let left = amount;
  for (const tipo of ['SERVICIO', 'ALQUILER', 'IVA', 'PUNITORIOS']) {
    for (const l of lines) {
      if (left <= 0.005) break;
      if (l.tipo !== tipo || l.importe <= 0) continue;
      const a = Math.min(left, l.importe);
      l.importe = round2(l.importe - a); left = round2(left - a);
    }
  }
  return lines.filter((l) => Math.abs(l.importe) >= 0.005);
};

/**
 * Alquiler y descuentos/bonificaciones cargados en el mes. Informativo: en un mes sin pagos, y en
 * recibos viejos que no guardaron el renglón, el alquiler viene neto y el descuento no se ve.
 */
const alquilerYDescuentos = (record) => ({
  alquilerMes: record.rentAmount || 0,
  descuentos: (record.services || []).filter((sv) => DISCOUNT_CATS.has(sv.conceptType?.category) && sv.amount)
    .map((sv) => ({ concepto: formatServiceLabel(sv), importe: -Math.abs(sv.amount) })),
});

/**
 * Lo del mes del reporte que se pagó en meses SIGUIENTES (al mirar un mes viejo). Informativo: no
 * suma a lo cobrado; evita que un pago parcial ya saldado después parezca un mes completo.
 */
const pagadoDespues = (record, contract, month, year) => {
  if (record.periodMonth !== month || record.periodYear !== year) return null;
  const desde = new Date(year, month, 1, 0, 0, 0);
  const txs = (record.transactions || []).filter((t) => new Date(t.paymentDate) >= desde);
  if (!txs.length) return null;
  const p = buildPagadoDelMes(record, txs, contract, desde);
  return { renglones: p.renglones, subtotal: round2(p.cash - p.sobrepago) };
};

/**
 * Lo que falta de servicios en una Deuda formal, servicio por servicio (Agua, Municipalidad...).
 * Parte de lo que dejan sin cubrir los recibos del mes (`computeCoverage`) y descuenta, en el
 * orden del cobro (servicios primero), lo que falte para llegar a `total` (crédito aplicado, etc.).
 * `total` es el `remainingServices` de la Deuda: el desglose nunca cambia el importe. Si los
 * servicios del mes no alcanzan para explicarlo, queda la línea única «Servicios».
 */
const serviciosDeLaDeuda = (record, total) => {
  if (total <= 0.005) return [];
  const unaLinea = [{ concepto: 'Servicios', importe: round2(total) }];
  const rem = computeCoverage(record, record.transactions || []).remaining.services
    .filter((s) => s.amount > 0.005).map((s) => ({ ...s }));
  let sobra = round2(rem.reduce((t, s) => t + s.amount, 0) - total);
  if (sobra < -1 || !rem.length) return unaLinea;
  for (const sv of rem) {
    if (sobra <= 0.005) break;
    const a = Math.min(sobra, sv.amount);
    sv.amount = round2(sv.amount - a); sobra = round2(sobra - a);
  }
  const lineas = rem.filter((s) => s.amount > 0.005)
    .map((s) => ({ concepto: s.service ? formatServiceLabel(s.service) : s.name, importe: s.amount }));
  // Diferencia de centavos (sobra < 0): va al último renglón para que la suma dé exacto.
  const dif = round2(total - lineas.reduce((t, l) => t + l.importe, 0));
  if (Math.abs(dif) > 1 || !lineas.length) return unaLinea;
  lineas[lineas.length - 1].importe = round2(lineas[lineas.length - 1].importe + dif);
  return lineas;
};

/**
 * Lo que se pagó de un mes VIEJO antes del mes del reporte (recibos con fecha anterior). Con
 * esto el PDF muestra el mes entero: total del mes − ya pagado = debe. Informativo: no suma a lo
 * cobrado del reporte.
 */
const pagadoAntes = (record, contract, month, year) => {
  if (monthKey(record.periodMonth, record.periodYear) >= monthKey(month, year)) return null;
  const desde = new Date(year, month - 1, 1, 0, 0, 0);
  const txs = (record.transactions || []).filter((t) => new Date(t.paymentDate) < desde);
  if (!txs.length) return null;
  const p = buildPagadoDelMes(record, txs, contract, desde);
  return { renglones: p.renglones, subtotal: round2(p.cash - p.sobrepago) };
};

const buildDeudaDelMes = async (record, contract, holidays, debtPreloaded, { isPostExpiry = !!record.isPostExpiry } = {}) => {
  const { computeRecordLiveFigures } = require('./monthlyRecordService');
  const { calculateDebtPunitory } = require('./debtService');
  const today = getTodayLocalString();
  const label = `${MONTH_NAMES[record.periodMonth]} ${record.periodYear}`;
  const lines = [];
  const add = (concepto, importe, tipo) => { if (Math.abs(importe) >= 0.005) lines.push({ concepto, importe: round2(importe), tipo }); };

  const debt = record.debt && record.debt.status !== 'PAID' ? record.debt : null;
  if (debt) {
    const x = await calculateDebtPunitory(debt, today, debtPreloaded, true);
    const debe = round2(x.remainingDebt + (x.unpaidAccumulatedPunitory || 0) + x.amount);
    if (debe <= 1) return null;
    const pun = round2((x.unpaidAccumulatedPunitory || 0) + x.amount);
    const dias = debtDelinquencyDays(debt, x.endDate || null);
    add(alquilerLabel(contract, record), x.remainingRent || 0, 'ALQUILER');
    for (const sv of serviciosDeLaDeuda(record, x.remainingServices || 0)) add(sv.concepto, sv.importe, 'SERVICIO');
    add('IVA 21%', x.iva || 0, 'IVA');
    add(`Punitorios (${dias} días)`, pun, 'PUNITORIOS');
    const sum = round2(lines.reduce((s, l) => s + l.importe, 0));
    const creditShownInReceipt = (debt.amountPaid || 0) > 0 || (record.transactions || []).length > 0;
    let renglones = lines;
    if (sum - debe > 0.01) {
      if (creditShownInReceipt) renglones = netCreditSilently(lines, round2(sum - debe));
      else add('Saldo a favor', -(sum - debe), 'SALDO_A_FAVOR');
    } else if (debe - sum > 0.01) add('Otros cargos', debe - sum, 'OTROS');
    return { periodMonth: record.periodMonth, periodYear: record.periodYear, periodLabel: label, esDeuda: true, renglones, debe, dias };
  }

  const f = await computeRecordLiveFigures(
    { ...record, transactions: [...(record.transactions || [])].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)) },
    // `isPostExpiry` DERIVADO (el de Control Mensual), no el flag guardado: puede estar viejo
    // (caso Gutiérrez ago-2026, ver post-expiry-flag-es-derivado).
    contract, holidays, { debtPreloaded, isPostExpiry },
  );
  if (!(f.balanceReal < -1)) return null;
  const debe = round2(-f.balanceReal);
  const iva = round2(f.ivaAmount || 0);
  const cov = computeCoverage(record, record.transactions || [], { iva });
  const rem = { services: cov.remaining.services.map((s) => ({ ...s })), rent: cov.remaining.rent, iva: cov.remaining.iva };
  const credit = Math.max(record.previousBalance || 0, 0);
  const { left: creditLeft } = applyCascade({ services: rem.services.map((s) => ({ ...s })), rent: rem.rent, iva: rem.iva }, credit);
  // Mismo orden que en "Pagos": alquiler, servicios, IVA, punitorios.
  add(alquilerLabel(contract, record), rem.rent, 'ALQUILER');
  for (const sv of rem.services) {
    if (sv.amount > 0.005) add(sv.service ? formatServiceLabel(sv.service) : sv.name, sv.amount, 'SERVICIO');
  }
  add('IVA 21%', rem.iva, 'IVA');
  const punPaid = round2((record.transactions || []).reduce((s, t) => s + (t.punitoryForgiven ? 0 : (t.concepts || []).filter((c) => c.type === 'PUNITORIOS').reduce((a, c) => a + c.amount, 0)), 0));
  const punOwed = round2(Math.max((f.totalPunitoriosHistoricos || 0) - punPaid, 0));
  add(`Punitorios (${f.livePunitoryDays || 0} días)`, punOwed, 'PUNITORIOS');
  // El crédito del mes anterior se aplica en el primer recibo; si ya hubo alguno, ahí se vio.
  const creditShownInReceipt = (record.transactions || []).length > 0;
  let renglones = lines;
  const creditUsed = round2(credit - creditLeft);
  if (creditUsed > 0.005) {
    if (creditShownInReceipt) renglones = netCreditSilently(renglones, creditUsed);
    else renglones.push({ concepto: 'Saldo a favor', importe: -creditUsed, tipo: 'SALDO_A_FAVOR' });
  }
  const sum = round2(renglones.reduce((s, l) => s + l.importe, 0));
  if (sum - debe > 0.01) {
    if (creditShownInReceipt) renglones = netCreditSilently(renglones, round2(sum - debe));
    else renglones.push({ concepto: 'Saldo a favor', importe: round2(-(sum - debe)), tipo: 'SALDO_A_FAVOR' });
  } else if (debe - sum > 0.01) renglones.push({ concepto: 'Otros cargos', importe: round2(debe - sum), tipo: 'OTROS' });
  return { periodMonth: record.periodMonth, periodYear: record.periodYear, periodLabel: label, esDeuda: false, renglones, debe, dias: f.livePunitoryDays || 0 };
};

/**
 * Honorarios de un contrato en el mes (función pura). Regla vigente (2026-08-17, confirmada):
 * % sobre el alquiler + los punitorios CUBIERTOS en el mes (efectivo + saldo a favor aplicado);
 * el DESCUENTO resta la base y la BONIFICACION no (`cobrado.alquilerHonorarios`); el descuento
 * manual de la pantalla resta aparte. Sin cobros en el mes: sin honorarios ni gastos.
 * @param {object} row   { totalCobrado, cobrado{alquiler, bonificacion, alquilerHonorarios?, punitorios}, serviciosDisponibles }
 * @param {object} opts  { honorariosPercent, descuentoManual, gastos{serviceIds, extras} }
 */
const calcHonorarios = (row, { honorariosPercent, descuentoManual, gastos } = {}) => {
  const pct = parseFloat(honorariosPercent) || 0;
  const items = [];
  for (const id of gastos?.serviceIds || []) {
    const sv = (row.serviciosDisponibles || []).find((x) => x.id === id);
    if (sv) items.push({ concepto: sv.concepto, importe: Math.abs(sv.importe) });
  }
  for (const ex of gastos?.extras || []) items.push({ concepto: ex.concepto || 'Extra', importe: parseFloat(ex.importe) || 0, isExtra: true });
  if ((row.totalCobrado || 0) <= 0.005 || (pct <= 0 && !items.length)) return null;
  const alquiler = row.cobrado?.alquilerHonorarios ?? round2((row.cobrado?.alquiler || 0) + (row.cobrado?.bonificacion || 0));
  const manual = parseFloat(descuentoManual) || 0;
  const base = round2(Math.max(0, alquiler + (row.cobrado?.punitorios || 0) - manual));
  const montoAlquiler = round2(base * pct / 100);
  const totalGastos = round2(items.reduce((s, g) => s + g.importe, 0));
  const monto = round2(montoAlquiler + totalGastos);
  if (monto <= 0.005 && !items.length) return null; // nada que liquidar (p. ej. mes sólo de servicios)
  return { porcentaje: pct, baseHonorarios: base, montoAlquiler, gastosAMiCargo: items, totalGastos, monto, montoEnLetras: numeroATexto(monto), descuentoManual: manual };
};

/**
 * Liquidación del mes por fecha de pago.
 * @param {object} options { contractIds, propertyIds, ownerId, honorariosPercent, gastosAMiCargo,
 *                           descuentosAlquiler, soloConPago }
 */
/**
 * Cadena de renovación completa de los contratos pedidos: sus antecesores (renewedFromContractId)
 * y sucesores. Un inquilino renovado tiene pagos en el contrato viejo y en el nuevo; si el reporte
 * se pide por el contrato vigente, sin esto los pagos del viejo quedan afuera (caso Chividini nov-2026).
 */
/** Índice de renovaciones del grupo: antecesor, sucesores e inicio de cada contrato. */
const renewalIndex = async (groupId) => {
  const all = await prisma.contract.findMany({ where: { groupId }, select: { id: true, renewedFromContractId: true, startDate: true } });
  const parent = new Map(all.map((c) => [c.id, c.renewedFromContractId]));
  const start = new Map(all.map((c) => [c.id, c.startDate]));
  const children = new Map();
  for (const c of all) {
    if (!c.renewedFromContractId) continue;
    if (!children.has(c.renewedFromContractId)) children.set(c.renewedFromContractId, []);
    children.get(c.renewedFromContractId).push(c.id);
  }
  return { parent, children, start };
};

/** Toda la cadena (antecesores y sucesores) de los ids pedidos. */
const chainFrom = (index, ids) => {
  const out = new Set();
  const stack = [...ids];
  while (stack.length) {
    const id = stack.pop();
    if (!id || out.has(id) || !index.parent.has(id)) continue;
    out.add(id);
    if (index.parent.get(id)) stack.push(index.parent.get(id));
    for (const ch of index.children.get(id) || []) stack.push(ch);
  }
  return [...out];
};

/** Contrato VIGENTE de la cadena de `id`: el último renovado (el sucesor más nuevo, hasta el final). */
const vigenteDe = (index, id) => {
  let cur = id;
  const seen = new Set();
  while (!seen.has(cur)) {
    seen.add(cur);
    const hijos = index.children.get(cur) || [];
    if (!hijos.length) break;
    cur = hijos.reduce((a, b) => ((index.start.get(b) || 0) > (index.start.get(a) || 0) ? b : a));
  }
  return cur;
};

const expandRenewalChain = async (groupId, ids) => chainFrom(await renewalIndex(groupId), ids);

/**
 * Mes sin recibos propios pagado con el saldo a favor que generó un pago de ESTE reporte.
 * Se agrega a `porMes` como pagado (renglones = lo que cubrió el crédito) y se descuenta del
 * `saldoAFavorGenerado` del mes que lo generó. Invariante por fila: Σ subtotal + saldo a favor
 * generado = efectivo cobrado (totalCobrado), igual que antes.
 */
const mesesPagadosConCreditoDelMes = async ({ ids, month, year, txs, rows, index, contractById }) => {
  const filaDe = (contractId) => rows.get(vigenteDe(index, contractId));
  const conSobrante = [...rows.values()].filter((r) => r.porMes.some((m) => (m.saldoAFavorGenerado || 0) > 0.005));
  if (!conSobrante.length) return;
  const reportTxIds = new Set(txs.map((t) => t.id));
  const desde = monthKey(month, year) - 12;
  const candidatos = (await prisma.monthlyRecord.findMany({
    where: {
      contractId: { in: ids },
      previousBalance: { gt: 0.005 },
      transactions: { none: {} },
      OR: [{ periodYear: { lt: year } }, { periodYear: year, periodMonth: { lte: month } }],
    },
    include: { services: { include: { conceptType: true } }, debt: { select: { status: true } } },
  })).filter((r) => !(r.debt && r.debt.status !== 'PAID') && monthKey(r.periodMonth, r.periodYear) > desde && conSobrante.includes(filaDe(r.contractId)))
    .sort((a, b) => monthKey(a.periodMonth, a.periodYear) - monthKey(b.periodMonth, b.periodYear));
  if (!candidatos.length) return;
  // El último pago de la cadena antes de cada candidato: si es de este reporte, el crédito salió de acá.
  const pagos = await prisma.paymentTransaction.findMany({
    where: { monthlyRecord: { contractId: { in: ids } } },
    select: { id: true, paymentDate: true, createdAt: true, monthlyRecord: { select: { contractId: true, periodMonth: true, periodYear: true } } },
    orderBy: [{ paymentDate: 'desc' }, { createdAt: 'desc' }],
  });
  for (const record of candidatos) {
    const row = filaDe(record.contractId);
    const k = monthKey(record.periodMonth, record.periodYear);
    const origen = pagos.find((t) => filaDe(t.monthlyRecord.contractId) === row
      && monthKey(t.monthlyRecord.periodMonth, t.monthlyRecord.periodYear) < k);
    if (!origen || !reportTxIds.has(origen.id)) continue;
    const contract = contractById.get(record.contractId);
    const iva = record.includeIva ? round2((record.rentAmount || 0) * 0.21) : 0;
    const cov = computeCoverage(record, [], { iva });
    const rem = { services: cov.remaining.services.map((sv) => ({ ...sv })), rent: cov.remaining.rent, iva: cov.remaining.iva };
    const credito = round2(record.previousBalance);
    const { applied, left } = applyCascade(rem, credito);
    // Mora del mes si la plata entró después del vencimiento (moraPorCreditoTardio): la paga lo
    // que sobra del crédito, igual que Control Mensual.
    const live = computeLiveRecordPunitory(
      { ...record, transactions: [], amountPaid: 0, creditDate: origen.paymentDate },
      contract, await getHolidaysForYear(record.periodYear), { isFullyPaid: false },
    );
    const moraPagada = round2(live.creditPaidPunitory || 0);
    const usado = round2(credito - left + moraPagada);
    // Sólo un mes que el crédito pagó ENTERO (mora incluida); uno pagado en parte sigue como
    // hasta ahora (debe el resto).
    if (usado <= 0.005 || cov.remaining.total - (credito - left) > 1 || (live.amount || 0) > 1) continue;
    // De ese crédito, lo que generaron los pagos de este reporte (el resto viene de antes).
    let delMes = 0;
    for (const m of row.porMes) {
      if (delMes >= usado - 0.005) break;
      const a = round2(Math.min(m.saldoAFavorGenerado || 0, usado - delMes));
      if (a <= 0.005) continue;
      m.saldoAFavorGenerado = round2(m.saldoAFavorGenerado - a);
      delMes = round2(delMes + a);
    }
    if (delMes <= 0.005) continue;
    row.saldoAFavorGenerado = round2(row.saldoAFavorGenerado - delMes);

    const [pm, py] = prevMonth(record.periodMonth, record.periodYear);
    const renglones = [];
    if (applied.rent > 0.005) renglones.push({ concepto: alquilerLabel(contract, record), importe: applied.rent, tipo: 'ALQUILER' });
    applied.services.forEach((a, i) => {
      if (a <= 0.005) return;
      const sv = rem.services[i].service;
      const cat = sv?.conceptType?.category;
      const base = sv ? formatServiceLabel(sv) : rem.services[i].name;
      renglones.push({ concepto: cat === 'IMPUESTO' || cat === 'SERVICIO' ? `${base} (período ${MONTH_NAMES[pm]} ${py})` : base, importe: a, tipo: 'SERVICIO' });
    });
    if (applied.iva > 0.005) renglones.push({ concepto: 'IVA 21%', importe: applied.iva, tipo: 'IVA' });
    if (moraPagada > 0.005) renglones.push({ concepto: `Punitorios (${live.days || 0} días)`, importe: moraPagada, tipo: 'PUNITORIOS' });
    if (usado - delMes > 0.005) renglones.push({ concepto: 'Saldo a favor', importe: round2(-(usado - delMes)), tipo: 'SALDO_A_FAVOR' });
    row.porMes.push({
      contratoId: record.contractId,
      periodMonth: record.periodMonth, periodYear: record.periodYear,
      periodLabel: `${MONTH_NAMES[record.periodMonth]} ${record.periodYear}`,
      mesContrato: contractMonthOfRecord(record),
      renglones,
      subtotal: delMes,
      saldoAFavorGenerado: 0,
      pagadoConSaldoAFavor: true,
      ...alquilerYDescuentos(record),
      despues: null,
      antes: null,
    });
    // Honorarios: el saldo a favor cuenta en el mes que se aplica (regla 2026-12-04).
    row.cobrado.alquiler = round2(row.cobrado.alquiler + applied.rent);
    row.cobrado.servicios = round2(row.cobrado.servicios + applied.services.reduce((t, a) => t + a, 0));
    row.cobrado.iva = round2(row.cobrado.iva + applied.iva);
    row.cobrado.punitorios = round2(row.cobrado.punitorios + moraPagada);
    for (const sv of record.services || []) {
      if (DISCOUNT_CATS.has(sv.conceptType?.category)) continue;
      row.serviciosDisponibles.push({ id: sv.id, concepto: `${formatServiceLabel(sv)} (${MONTH_NAMES[record.periodMonth]})`, importe: sv.amount });
    }
  }
};

const getLiquidacionPorFecha = async (groupId, month, year, options = {}) => {
  const { getEmpresaData, resolveOwnerBank, groupTransaccionesByFecha } = require('./reportDataService');
  const { getOrCreateMonthlyRecords, controlMensualSlot } = require('./monthlyRecordService');
  const { preloadDebtDependencies } = require('./debtService');
  // `soloLectura`: auditorías sobre producción. Sin esto el reporte crea/refresca registros del mes.
  if (!options.soloLectura) {
    try { await getOrCreateMonthlyRecords(groupId, month, year); } catch (e) { /* el reporte igual se arma */ }
  }

  // Lecturas independientes en paralelo (antes eran en serie: el reporte tardaba la suma de todas).
  const [index, empresa] = await Promise.all([renewalIndex(groupId), getEmpresaData(groupId)]);
  if (options.contractIds?.length) {
    options = { ...options, contractIds: chainFrom(index, options.contractIds) };
  }

  const contractInclude = {
    tenant: true,
    contractTenants: { include: { tenant: true }, orderBy: { isPrimary: 'desc' } },
    property: { include: { owner: { include: { transferBeneficiary: true } }, transferBeneficiary: true } },
    rentHistory: { orderBy: { effectiveFromMonth: 'desc' } },
  };
  const contracts = await prisma.contract.findMany({ where: contractWhere(groupId, options), include: contractInclude });
  // Un inquilino renovado es UNA fila: se cargan todos los miembros de su cadena (aunque el filtro
  // no los traiga), para que los pagos y deudas del contrato viejo caigan en la misma fila.
  const cargados = new Set(contracts.map((c) => c.id));
  const faltan = [...new Set(contracts.flatMap((c) => chainFrom(index, [c.id])))].filter((id) => !cargados.has(id));
  if (faltan.length) contracts.push(...await prisma.contract.findMany({ where: { id: { in: faltan } }, include: contractInclude }));
  const contractById = new Map(contracts.map((c) => [c.id, c]));
  const ids = contracts.map((c) => c.id);
  if (!ids.length) return [];

  const monthStart = new Date(year, month - 1, 1, 0, 0, 0);
  const today = getTodayLocalString();
  const { findUnclosedOwingRecords, lastClosedKey } = require('./unclosedMonths');
  // Todo lo que depende sólo de los contratos, en paralelo: pagos del mes, meses que deben
  // (hasta el mes del reporte inclusive) y el último cierre + meses sin cerrar que deben.
  // Los meses sin cerrar siguen la MISMA regla que "Pagar varios" y el bloqueo de cobro.
  const [txs, owingRecords, capKey, unclosedList] = await Promise.all([
    getPagosDelMes(groupId, month, year, { contractIds: ids }),
    prisma.monthlyRecord.findMany({
      where: {
        contractId: { in: ids },
        OR: [{ periodYear: { lt: year } }, { periodYear: year, periodMonth: { lte: month } }],
        AND: [{ OR: [{ status: { in: ['PENDING', 'PARTIAL'] } }, { debt: { status: { in: ['OPEN', 'PARTIAL'] } } }] }],
      },
      include: {
        services: { include: { conceptType: true } },
        transactions: { include: { concepts: true }, orderBy: { createdAt: 'asc' } },
        debt: { include: { payments: { orderBy: { createdAt: 'asc' } } } },
      },
      orderBy: [{ periodYear: 'asc' }, { periodMonth: 'asc' }],
    }),
    lastClosedKey(groupId, today),
    findUnclosedOwingRecords({ groupId, contractIds: ids, today }),
  ]);
  const unclosedIds = new Set(unclosedList.map((x) => x.record.id));
  const openDebts = owingRecords.map((r) => r.debt).filter((d) => d && d.status !== 'PAID');
  const debtPreloaded = openDebts.length ? await preloadDebtDependencies(openDebts) : null;
  const holidaysByYear = new Map();
  const holidaysFor = async (y) => {
    if (!holidaysByYear.has(y)) holidaysByYear.set(y, await getHolidaysForYear(y));
    return holidaysByYear.get(y);
  };

  const rows = new Map();
  // Una fila por inquilino (cadena de renovación): la identidad y los datos de cabecera son los
  // del contrato vigente; los meses de los contratos anteriores se suman ahí, cada uno con su periodo.
  const rowFor = (contrato) => {
    const contract = contractById.get(vigenteDe(index, contrato.id)) || contrato;
    if (!rows.has(contract.id)) {
      const isProp = contract.contractType === 'PROPIETARIO';
      const tenants = contract.contractTenants?.length ? contract.contractTenants.map((ct) => ct.tenant) : (contract.tenant ? [contract.tenant] : []);
      const primary = tenants[0] || null;
      rows.set(contract.id, {
        contractId: contract.id,
        contractType: contract.contractType || 'INQUILINO',
        empresa,
        currency: empresa.currency || 'ARS',
        inquilino: {
          nombre: isProp ? (contract.property?.owner?.name || 'Propietario') : (tenants.map((t) => t.name).join(' / ') || 'Sin inquilino'),
          dni: isProp ? (contract.property?.owner?.dni || '') : (primary?.dni || ''),
          email: isProp ? (contract.property?.owner?.email || '') : (primary?.email || ''),
          telefono: isProp ? (contract.property?.owner?.phone || '') : (primary?.phone || ''),
          esPropietario: isProp,
        },
        propiedad: { direccion: contract.property?.address || 'Sin dirección', piso: contract.property?.floor, depto: contract.property?.apartment },
        propietario: {
          nombre: contract.property?.owner?.name || '',
          dni: contract.property?.owner?.dni || '',
          banco: resolveOwnerBank(contract.property?.owner, contract.property),
        },
        periodo: { mes: month, anio: year, label: `${MONTH_NAMES[month]} ${year}` },
        pagos: [],
        porMes: [],
        totalCobrado: 0,
        saldoAFavorGenerado: 0,
        cobrado: { alquiler: 0, servicios: 0, iva: 0, punitorios: 0, bonificacion: 0, descuento: 0 },
        deudas: [],
        totalAdeudado: 0,
        serviciosDisponibles: [],
        honorarios: null,
        honorariosCobrado: 0,
      });
    }
    return rows.get(contract.id);
  };

  // 1) Pagos del mes, agrupados por mes de origen.
  const txByRecord = new Map();
  for (const t of txs) {
    const rid = t.monthlyRecordId;
    if (!txByRecord.has(rid)) txByRecord.set(rid, []);
    txByRecord.get(rid).push(t);
  }
  const rawPagosByContract = new Map();
  for (const [, list] of txByRecord) {
    const record = list[0].monthlyRecord;
    const contract = contractById.get(record.contractId);
    if (!contract) continue;
    const row = rowFor(contract);
    const p = buildPagadoDelMes(record, list, contract, monthStart);
    row.porMes.push({
      contratoId: record.contractId,
      periodMonth: record.periodMonth, periodYear: record.periodYear,
      periodLabel: `${MONTH_NAMES[record.periodMonth]} ${record.periodYear}`,
      mesContrato: contractMonthOfRecord(record),
      renglones: p.renglones,
      subtotal: round2(p.cash - p.sobrepago),
      saldoAFavorGenerado: p.sobrepago,
      ...alquilerYDescuentos(record),
      despues: pagadoDespues(record, contract, Number(month), Number(year)),
      antes: pagadoAntes(record, contract, Number(month), Number(year)),
    });
    row.totalCobrado = round2(row.totalCobrado + p.cash);
    row.saldoAFavorGenerado = round2(row.saldoAFavorGenerado + p.sobrepago);
    for (const k of Object.keys(row.cobrado)) row.cobrado[k] = round2(row.cobrado[k] + p.cobrado[k]);
    for (const sv of record.services || []) {
      if (DISCOUNT_CATS.has(sv.conceptType?.category)) continue;
      row.serviciosDisponibles.push({ id: sv.id, concepto: `${formatServiceLabel(sv)} (${MONTH_NAMES[record.periodMonth]})`, importe: sv.amount });
    }
    if (!rawPagosByContract.has(row.contractId)) rawPagosByContract.set(row.contractId, []);
    for (const t of list) {
      rawPagosByContract.get(row.contractId).push({
        fecha: t.paymentDate, monto: t.amount, metodo: t.paymentMethod,
        inquilino: row.inquilino.nombre, propiedad: row.propiedad.direccion,
        conceptos: (t.concepts || []).map((c) => ({ tipo: c.type, descripcion: c.description, monto: c.amount })),
      });
    }
  }
  // 1b) Meses pagados SÓLO con el saldo a favor que dejó un pago de este mes (caso Yocsina
  // dic-2026: la transferencia del 17/12 pagó la deuda de Noviembre y el sobrante pagó Diciembre,
  // que no tiene recibo propio). Pedido del usuario 2026-12-21: ese mes sale como pagado en este
  // reporte y el sobrante deja de figurar como "saldo a favor". Lo cobrado (efectivo) no cambia:
  // se pasa del saldo a favor generado al mes que pagó.
  await mesesPagadosConCreditoDelMes({ ids, month: Number(month), year: Number(year), txs, rows, index, contractById });
  for (const [cid, list] of rawPagosByContract) rows.get(cid).pagos = groupTransaccionesByFecha(list);
  for (const row of rows.values()) row.porMes.sort((a, b) => monthKey(a.periodMonth, a.periodYear) - monthKey(b.periodMonth, b.periodYear));

  // 2) Deudas: todos los meses que debe hasta el mes del reporte. Un mes SIN Deuda ya pasado
  // el último cierre cuenta sólo si `findUnclosedOwingRecords` lo considera un mes que debe
  // (capKey / unclosedIds, calculados arriba en paralelo).
  for (const record of owingRecords) {
    const contract = contractById.get(record.contractId);
    if (!contract) continue;
    const hasOpenDebt = record.debt && record.debt.status !== 'PAID';
    // Sólo los meses que Control Mensual muestra (misma regla: `controlMensualSlot`): fuera
    // quedan las deudas post-rescisión (decisión 2026-10-20) y los contratos rescindidos sin
    // renovar. El mes extra post-vencimiento (sólo servicios) nunca pasa a Deuda pero se debe
    // igual y Control Mensual lo muestra (Alem 960, sep-2026).
    if (!(contract.active || contract.renewedAt)) continue;
    const slot = controlMensualSlot(contract, record.periodMonth, record.periodYear);
    if (!slot) continue;
    if (!hasOpenDebt && !slot.isPostExpiry && capKey !== null && monthKey(record.periodMonth, record.periodYear) <= capKey && !unclosedIds.has(record.id)) continue;
    const d = await buildDeudaDelMes(record, contract, await holidaysFor(record.periodYear), debtPreloaded, { isPostExpiry: !!slot.isPostExpiry });
    if (!d) continue;
    d.contratoId = contract.id;
    d.mesContrato = contractMonthOfRecord(record);
    Object.assign(d, alquilerYDescuentos(record));
    d.despues = pagadoDespues(record, contract, Number(month), Number(year));
    d.antes = pagadoAntes(record, contract, Number(month), Number(year));
    const row = rowFor(contract);
    row.deudas.push(d);
    row.totalAdeudado = round2(row.totalAdeudado + d.debe);
  }

  // 3) Honorarios.
  for (const row of rows.values()) {
    const cid = row.contractId;
    row.cobrado.alquilerHonorarios = round2(row.cobrado.alquiler + row.cobrado.bonificacion);
    row.honorarios = calcHonorarios(row, {
      honorariosPercent: options.honorariosPercent,
      descuentoManual: options.descuentosAlquiler?.[cid],
      gastos: options.gastosAMiCargo?.[cid],
    });
    row.honorariosCobrado = row.honorarios ? row.honorarios.monto : 0;
    row.totalCobradoEnLetras = numeroATexto(row.totalCobrado);
    row.sinCobros = row.totalCobrado <= 0.005;
  }

  let out = [...rows.values()].filter((r) => !r.sinCobros || r.totalAdeudado > 0);
  if (options.soloConPago) out = out.filter((r) => !r.sinCobros);
  out.sort((a, b) => {
    const A = (a.propiedad?.direccion || '').trim().replace(/\s+/g, ' ');
    const B = (b.propiedad?.direccion || '').trim().replace(/\s+/g, ' ');
    return A.localeCompare(B, 'es', { numeric: true, sensitivity: 'base' });
  });
  return out;
};

/** Totales generales. Misma función en el frontend (frontend/src/utils/reportTotals.js). */
const computeGrandTotalsPorFecha = (rows) => {
  const t = {
    grandTotal: 0, grandAlquilerCobrado: 0, grandServiciosCobrado: 0, grandIvaCobrado: 0,
    grandPunitoriosCobrado: 0, grandSaldoAFavorGenerado: 0, grandAdeudado: 0, grandHonorarios: 0,
    conCobros: 0, sinCobros: 0, conDeuda: 0,
  };
  for (const r of rows || []) {
    t.grandTotal += r.totalCobrado || 0;
    t.grandAlquilerCobrado += r.cobrado?.alquilerHonorarios ?? r.cobrado?.alquiler ?? 0;
    t.grandServiciosCobrado += r.cobrado?.servicios || 0;
    t.grandIvaCobrado += r.cobrado?.iva || 0;
    t.grandPunitoriosCobrado += r.cobrado?.punitorios || 0;
    t.grandSaldoAFavorGenerado += r.saldoAFavorGenerado || 0;
    t.grandAdeudado += r.totalAdeudado || 0;
    t.grandHonorarios += r.honorariosCobrado || 0;
    if (r.sinCobros) t.sinCobros += 1; else t.conCobros += 1;
    if ((r.totalAdeudado || 0) > 0) t.conDeuda += 1;
  }
  for (const k of Object.keys(t)) t[k] = Math.round(t[k] * 100) / 100;
  return t;
};

/**
 * El RECUADRO de un contrato, tal como se muestra (fuente única de PDF, Word, HTML, Excel y
 * la pantalla). Decisión del usuario 2026-12-04: la lista de pagos (fecha / medio / monto) NO
 * va en el recuadro; va abajo, en "Pagos registrados".
 *   { titulo, subtitulo, cobrado, debe, secciones: [{ titulo, grupos: [{ titulo, lineas, pie }],
 *     vacio, total: { texto, importe, deuda }, nota: { texto, importe } }], honorarios }
 */
const liquidacionBox = (row) => {
  const addr = [row.propiedad?.direccion, row.propiedad?.piso ? `Piso ${row.propiedad.piso}` : null, row.propiedad?.depto].filter(Boolean).join(', ');
  const secciones = [];
  if (row.porMes.length) {
    secciones.push({
      titulo: `Pagos de ${row.periodo.label}`,
      grupos: row.porMes.map((m) => ({
        titulo: m.periodLabel,
        lineas: m.renglones.map((l) => ({ concepto: l.concepto, importe: l.importe, tipo: l.tipo })),
      })),
      total: { texto: 'Total cobrado en el mes', importe: row.totalCobrado },
      nota: row.saldoAFavorGenerado > 0.005 ? { texto: 'Saldo a favor', importe: row.saldoAFavorGenerado } : null,
    });
  } else {
    secciones.push({ titulo: `Pagos de ${row.periodo.label}`, grupos: [], vacio: `Sin cobros en ${row.periodo.label}` });
  }
  if (row.deudas.length) {
    secciones.push({
      titulo: 'Deudas',
      grupos: row.deudas.map((d) => ({
        titulo: d.periodLabel,
        lineas: d.renglones.map((l) => ({ concepto: l.concepto, importe: l.importe, tipo: l.tipo })),
        pie: { texto: 'Debe', importe: d.debe },
      })),
      total: { texto: 'Total adeudado', importe: row.totalAdeudado, deuda: true },
    });
  }
  return {
    titulo: addr,
    subtitulo: row.inquilino?.nombre || '',
    cobrado: row.totalCobrado,
    debe: row.totalAdeudado || 0,
    secciones,
    honorarios: row.honorarios || null,
  };
};

/** Versión plana del recuadro (Excel "Detalle" y tests). Sin la lista de pagos. */
const liquidacionDisplayLines = (row) => {
  const box = liquidacionBox(row);
  const out = [{ kind: 'contrato', text: box.titulo, sub: box.subtitulo, importe: box.cobrado }];
  for (const sec of box.secciones) {
    if (sec.vacio) { out.push({ kind: 'sinCobros', text: sec.vacio }); continue; }
    out.push({ kind: 'seccion', text: sec.titulo });
    for (const g of sec.grupos) {
      out.push({ kind: 'mes', text: g.titulo });
      for (const l of g.lineas) out.push({ kind: 'renglon', text: l.concepto, importe: l.importe, tipo: l.tipo });
      if (g.pie) out.push({ kind: 'debe', text: g.pie.texto, importe: g.pie.importe });
    }
    out.push({ kind: 'total', text: sec.total.texto, importe: sec.total.importe, deuda: !!sec.total.deuda });
    if (sec.nota) out.push({ kind: 'nota', text: sec.nota.texto, importe: sec.nota.importe });
  }
  return out;
};

module.exports = {
  liquidacionBox,
  liquidacionDisplayLines,
  getPagosDelMes, getLiquidacionPorFecha, computeGrandTotalsPorFecha,
  buildPagadoDelMes, buildDeudaDelMes, calcHonorarios, monthRange, mesLiquidacion, MONTH_NAMES,
  expandRenewalChain, vigenteDe, chainFrom,
};
