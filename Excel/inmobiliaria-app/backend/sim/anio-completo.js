/*
 * SIMULACIÓN DE UN AÑO COMPLETO (ene–dic 2026) con 10 contratos, contra una base DESCARTABLE
 * (la de los tests de integración), con el motor REAL y el reloj simulado.
 *
 * Objetivo (pedido del usuario 2026-12-04): que ni los pagos ni Control Mensual aumenten o
 * disminuyan el total de manera fantasma. Invariantes que se verifican EN CADA PASO:
 *   PAGO      si debe X y paga P (mismo día) → después debe max(X−P, 0) y queda max(P−X, 0) a favor.
 *   SERVICIO  agregar/borrar un servicio o activar el IVA mueve la deuda exactamente ese monto.
 *   CIERRE    cerrar el mes (pasar a Deuda) no cambia lo que se debe.
 *   MORA      entre dos días sin novedades la deuda crece exactamente base × 0,6% × días, con la
 *             base que corresponde según la regla (sin pagos: sólo alquiler; con pagos: lo que
 *             falta; todo cubierto: compuesto sobre la mora impaga; Deuda: ídem).
 *   AÑO       Σ pagos = Σ cargos + Σ mora − Σ lo que se debe al final + saldo a favor final.
 *   RECIBOS   auditoría A1–A9 a fin de cada mes; Liquidación: Σ meses = Σ recibos.
 *
 * Correr:
 *   node test/integration/docker-test-db.js up
 *   DATABASE_URL=postgresql://test:test@localhost:55433/inmotest TZ=UTC node -r ./sim/clock.js sim/anio-completo.js
 */
'use strict';

const url = process.env.DATABASE_URL || '';
if (!/localhost:55433\/inmotest/.test(url)) {
  console.error('ABORTADO: esta simulación escribe; correrla sólo contra la base descartable de tests (localhost:55433/inmotest).');
  process.exit(2);
}
if (typeof global.__setNow !== 'function') {
  console.error('ABORTADO: correr con -r ./sim/clock.js');
  process.exit(2);
}

const fs = require('fs');
const path = require('path');
const prisma = require('../src/lib/prisma');
const { createGroup, createProperty, createTenant, cleanupGroup } = require('../test/integration/fixtures');
const { flushRecalculation } = require('../test/integration/flush');
const { getOrCreateMonthlyRecords } = require('../src/services/monthlyRecordService');
const { addService, removeService } = require('../src/services/monthlyServiceService');
const { closeMonth } = require('../src/services/monthlyCloseService');
const { registerPayment, deleteTransaction, getPaymentHistory } = require('../src/services/paymentTransactionService');
const { payDebt, payDebtsBulk } = require('../src/services/debtService');
const { applyAdjustmentToCalendar } = require('../src/services/adjustmentService');
const { auditPagos } = require('../src/utils/auditPagos');
const { getLiquidacionPorFecha, computeGrandTotalsPorFecha } = require('../src/services/liquidacionPorFecha');
const monthlyRecordsController = require('../src/controllers/monthlyRecordsController');
const contractsController = require('../src/controllers/contractsController');

const RATE = 0.006;
const YEAR = 2026;
const r2 = (n) => Math.round((n || 0) * 100) / 100;
const ymd = (m, d) => `${YEAR}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const lastDay = (m) => new Date(YEAR, m, 0).getDate();
const MES = ['', 'ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

// ─── Registro de resultados ──────────────────────────────────────────────────────────────
const checks = { ok: 0, fail: 0 };
const fallas = [];
const log = [];
const check = (kind, cond, msg, extra = {}) => {
  if (cond) { checks.ok += 1; return true; }
  checks.fail += 1;
  fallas.push({ kind, msg, ...extra });
  console.log(`  ✗ [${kind}] ${msg}`);
  return false;
};
const near = (a, b, tol = 1) => Math.abs((a || 0) - (b || 0)) <= tol;

// ─── Llamar a un controlador real con req/res falsos (res NO puede ser thenable) ─────────
const callController = async (fn, req) => {
  let out = null; let err = null;
  const state = {};
  const res = new Proxy({}, {
    get: (_, k) => {
      if (k === 'then') return undefined;
      if (k === 'status') return (c) => { state.code = c; return res; };
      if (k === 'json') return (b) => { out = { status: state.code || 200, body: b }; return res; };
      return () => res;
    },
  });
  await fn(req, res, (e) => { err = e; });
  // Algunos controladores van envueltos y no devuelven la promesa: esperar la respuesta real.
  for (let i = 0; i < 4800 && !out && !err; i++) await new Promise((r) => setTimeout(r, 25));
  if (err) throw err;
  if (!out) throw new Error('el controlador no respondió');
  if (out && out.status >= 400) throw new Error(`controller ${out.status}: ${JSON.stringify(out.body).slice(0, 200)}`);
  return out?.body?.data ?? out?.body;
};

// ─── Estado ──────────────────────────────────────────────────────────────────────────────
let G; // group
const C = {}; // contratos por clave
const types = {};
const setNow = (m, d) => global.__setNow(YEAR, m, d);
const flush = () => flushRecalculation(prisma, G.id, { timeoutMs: 20000 });

/** Contrato vigente de la clave en el mes (C7 se renueva en julio). */
const contractFor = (key, m) => (key === 'C7' && m >= 7 ? C.C7b : C[key]);
const { getEffectiveGraceDate } = require('../src/utils/punitory');
/** Día efectivo de gracia del mes (el 10, o el siguiente hábil si cae fin de semana). */
const graceDay = (m) => getEffectiveGraceDate(YEAR, m, 10, []).getDate();

/** Lo que Control Mensual muestra HOY para ese mes del contrato. */
async function view(key, m) {
  const c = contractFor(key, m);
  if (!c) return null;
  const recs = await getOrCreateMonthlyRecords(G.id, m, YEAR);
  const r = recs.find((x) => x.contractId === c.id);
  if (!r) return null;
  const openDebt = r.debtInfo && r.debtInfo.status !== 'PAID';
  return {
    r,
    owed: r2(openDebt ? r.debtInfo.liveCurrentTotal : r.debeNextMonth),
    aFavor: r2(openDebt ? 0 : r.aFavorNextMonth),
    openDebt,
    debtId: r.debt?.id || null,
  };
}

/** Base de mora que corresponde HOY según la regla de negocio (oráculo de la invariante MORA). */
async function baseEsperada(v) {
  const rec = await prisma.monthlyRecord.findUnique({
    where: { id: v.r.id },
    include: { transactions: { include: { concepts: true } }, debt: true },
  });
  if (v.openDebt) {
    const d = rec.debt;
    const hasPayment = (d.amountPaid || 0) > 0 || (d.previousRecordPayment || 0) > 0;
    const totalBase = (d.unpaidRentAmount || 0) + (d.unpaidServicesAmount || 0);
    if (!hasPayment) return { base: r2(d.unpaidRentAmount || 0), regla: 'Deuda sin pagos: sólo alquiler' };
    const remaining = Math.max(totalBase - (d.amountPaid || 0), 0);
    const paidToPun = Math.max((d.amountPaid || 0) + (d.appliedCredit || 0) - totalBase, 0);
    const unpaidAcc = Math.max((d.accumulatedPunitory || 0) - paidToPun, 0);
    return remaining > 0
      ? { base: r2(remaining + unpaidAcc), regla: 'Deuda con pagos: lo que falta + mora impaga (compuesto)' }
      : { base: r2(unpaidAcc), regla: 'Deuda con cargos cubiertos: sobre la mora impaga' };
  }
  const punPaid = rec.transactions.reduce((s, t) => s + (t.punitoryForgiven ? 0 : t.concepts.filter((c) => c.type === 'PUNITORIOS').reduce((a, c) => a + c.amount, 0)), 0);
  const cash = Math.max((rec.amountPaid || 0) - punPaid, 0);
  const credit = Math.max(rec.previousBalance || 0, 0);
  const iva = rec.includeIva ? rec.rentAmount * 0.21 : 0;
  const net = rec.rentAmount + rec.servicesTotal + iva;
  if (cash + credit <= 0) return { base: r2(rec.rentAmount), regla: 'Mes sin pagos: sólo alquiler' };
  if (cash + credit >= net - 1) return { base: r2(v.owed), regla: 'Cargos cubiertos: sobre la mora impaga' };
  if (cash <= 0) return { base: r2(Math.max(rec.rentAmount - credit, 0)), regla: 'Sólo saldo a favor: alquiler − crédito' };
  return { base: r2(Math.max(rec.rentAmount + Math.max(rec.servicesTotal, 0) + iva - cash - credit, 0)), regla: 'Con pagos: lo que falta de los cargos' };
}

/**
 * Regla CONFIRMADA (2026-12-04, "dejarlo como está"): un cargo agregado/quitado después de un
 * pago parcial del mes cambia la base de la mora DESDE EL ÚLTIMO PAGO (ambos días inclusive),
 * no desde que se cargó. Devuelve ese extra para la invariante SERVICIO.
 */
async function moraRetroactiva(v, delta, m, d) {
  if (v.openDebt || d <= graceDay(m)) return 0;
  const rec = await prisma.monthlyRecord.findUnique({ where: { id: v.r.id }, include: { transactions: { include: { concepts: true } } } });
  const punPaid = rec.transactions.reduce((s, t) => s + t.concepts.filter((c) => c.type === 'PUNITORIOS').reduce((a, c) => a + c.amount, 0), 0);
  const cash = (rec.amountPaid || 0) - punPaid;
  if (cash <= 0) return 0; // sin pagos la base es sólo el alquiler: un servicio no genera mora
  const last = rec.transactions.reduce((a, t) => (new Date(t.paymentDate) > new Date(a.paymentDate) ? t : a));
  const lastDay = new Date(last.paymentDate).getDate();
  const iva = rec.includeIva ? rec.rentAmount * 0.21 : 0;
  if (cash + Math.max(rec.previousBalance || 0, 0) >= rec.rentAmount + rec.servicesTotal + iva - 1) return 0;
  return r2(delta * RATE * (d - lastDay + 1));
}

/**
 * Regla CONFIRMADA (2026-12-04): en el mes abierto la mora no corre sobre la mora impaga; al
 * pasar a Deuda sí, retroactivamente desde el último pago (ancla). El cierre suma exactamente
 * mora impaga del último pago × 0,6% × días (ancla..cierre, inclusive).
 */
async function saltoDeCierreEsperado(v, closeDate) {
  const rec = await prisma.monthlyRecord.findUnique({ where: { id: v.r.id }, include: { transactions: { include: { concepts: true }, orderBy: [{ paymentDate: 'asc' }, { createdAt: 'asc' }] } } });
  const txs = rec.transactions;
  if (!txs.length) return 0;
  const last = txs[txs.length - 1];
  const punLast = last.concepts.filter((c) => c.type === 'PUNITORIOS').reduce((a, c) => a + c.amount, 0);
  const frozenUnpaid = Math.max((rec.punitoryAmount || 0) - punLast, 0);
  if (frozenUnpaid <= 0 || v.owed <= 1) return 0;
  const iva = rec.includeIva ? rec.rentAmount * 0.21 : 0;
  const punPaid = txs.reduce((s, t) => s + t.concepts.filter((c) => c.type === 'PUNITORIOS').reduce((a, c) => a + c.amount, 0), 0);
  const cash = (rec.amountPaid || 0) - punPaid;
  if (cash + Math.max(rec.previousBalance || 0, 0) >= rec.rentAmount + rec.servicesTotal + iva - 1) return 0; // ya era compuesto
  const days = Math.round((closeDate - new Date(new Date(last.paymentDate).setHours(0, 0, 0, 0))) / 86400000) + 1;
  return r2(frozenUnpaid * RATE * days);
}

// ─── Operaciones con su invariante ───────────────────────────────────────────────────────

/** Paga P (o "lo que debe" si amount es 'todo') al mes m del contrato, el día d. */
async function pagar(key, m, d, amount, method = 'TRANSFERENCIA', tag = '', payMonth = m) {
  // m = mes de origen (el que se paga); payMonth = mes de la FECHA del pago (para pagar una
  // deuda vieja en un mes posterior).
  setNow(payMonth, d);
  const v = await view(key, m);
  const P = amount === 'todo' ? v.owed : r2(typeof amount === 'function' ? amount(v.owed) : amount);
  if (P <= 0) return null;
  let tx = null;
  if (v.openDebt) {
    await payDebt(v.debtId, P, ymd(payMonth, d), method);
  } else {
    const res = await registerPayment(G.id, v.r.id, { paymentDate: ymd(payMonth, d), amount: P, paymentMethod: method });
    tx = res.transaction;
  }
  await flush();
  const after = await view(key, m);
  const ctx = { contrato: key, mes: m, dia: d, debia: v.owed, pago: P, debe: after.owed, aFavor: after.aFavor, tag };
  check('PAGO', near(after.owed, Math.max(v.owed - P, 0)),
    `${key} ${MES[m]} día ${d}: debía ${v.owed}, pagó ${P} → debe ${after.owed} (esperado ${r2(Math.max(v.owed - P, 0))}) ${tag}`, ctx);
  if (!v.openDebt) {
    check('PAGO', near(after.aFavor, Math.max(P - v.owed, 0)),
      `${key} ${MES[m]} día ${d}: pagó ${P} de ${v.owed} → a favor ${after.aFavor} (esperado ${r2(Math.max(P - v.owed, 0))})`, ctx);
  }
  log.push({ op: 'pago', ...ctx });
  return tx;
}

/** "Pagar varios": deudas viejas + el mes actual, en un solo pago. */
async function pagarVarios(key, mesesDeuda, mesActual, d, amount, method = 'EFECTIVO') {
  setNow(mesActual, d);
  const vs = [];
  for (const m of mesesDeuda) vs.push(await view(key, m));
  const vCur = await view(key, mesActual);
  const before = r2(vs.reduce((s, v) => s + v.owed, 0) + vCur.owed);
  const P = typeof amount === 'function' ? r2(amount(before)) : amount;
  await payDebtsBulk(G.id, vs.map((v) => v.debtId), P, ymd(mesActual, d), method, null, vCur.r.id);
  await flush();
  let after = 0;
  for (const m of [...mesesDeuda, mesActual]) after += (await view(key, m)).owed;
  after = r2(after);
  check('PAGO', near(after, Math.max(before - P, 0), 2),
    `${key} "Pagar varios" ${mesesDeuda.map((m) => MES[m]).join('+')}+${MES[mesActual]} día ${d}: debía ${before}, pagó ${P} → debe ${after} (esperado ${r2(Math.max(before - P, 0))})`,
    { contrato: key, mes: mesActual, dia: d, debia: before, pago: P, debe: after });
  log.push({ op: 'pagarVarios', contrato: key, meses: mesesDeuda, mesActual, debia: before, pago: P, debe: after });
}

/** Agrega un servicio: la deuda tiene que subir exactamente el monto. */
async function servicio(key, m, d, name, amount) {
  setNow(m, d);
  const v = await view(key, m);
  const created = await addService(v.r.id, types[name].id, amount);
  await flush();
  const after = await view(key, m);
  const cat = types[name].category;
  const delta = cat === 'DESCUENTO' || cat === 'BONIFICACION' ? -amount : amount;
  const esperado = r2(Math.max(v.owed + delta, 0) - Math.max(0, v.aFavor - Math.max(-(v.owed + delta), 0)) * 0);
  const retro = await moraRetroactiva(v, delta, m, d);
  const okDebe = near(after.owed - after.aFavor, v.owed - v.aFavor + delta + retro);
  check('SERVICIO', okDebe,
    `${key} ${MES[m]} día ${d}: ${cat === 'BONIFICACION' || cat === 'DESCUENTO' ? 'descuento' : 'servicio'} ${name} ${amount}: debía ${v.owed} (a favor ${v.aFavor}) → debe ${after.owed} (a favor ${after.aFavor}); esperado neto ${r2(v.owed - v.aFavor + delta + retro)} (mora retroactiva ${retro})`,
    { contrato: key, mes: m, dia: d, servicio: name, monto: amount, debia: v.owed, debe: after.owed, esperado });
  return created;
}

async function borrarServicio(key, m, d, created, name) {
  setNow(m, d);
  const v = await view(key, m);
  const retro = await moraRetroactiva(v, -created.amount, m, d);
  await removeService(created.id);
  await flush();
  const after = await view(key, m);
  check('SERVICIO', near(after.owed - after.aFavor, v.owed - v.aFavor - created.amount + retro),
    `${key} ${MES[m]} día ${d}: borra ${name} ${created.amount}: debía ${v.owed} (a favor ${v.aFavor}) → debe ${after.owed} (a favor ${after.aFavor})`,
    { contrato: key, mes: m, dia: d });
}

async function activarIva(key, m, d) {
  setNow(m, d);
  const v = await view(key, m);
  const iva = r2(v.r.rentAmount * 0.21);
  const retro = await moraRetroactiva(v, iva, m, d);
  await callController(monthlyRecordsController.toggleIva, { params: { groupId: G.id, recordId: v.r.id }, body: { includeIva: true } });
  await flush();
  const after = await view(key, m);
  check('SERVICIO', near(after.owed - after.aFavor, v.owed - v.aFavor + iva + retro),
    `${key} ${MES[m]} día ${d}: activa IVA (${iva}): debía ${v.owed} → debe ${after.owed}`, { contrato: key, mes: m, dia: d });
}

async function anularUltimoPago(key, m, d) {
  setNow(m, d);
  const v = await view(key, m);
  const last = await prisma.paymentTransaction.findFirst({ where: { monthlyRecordId: v.r.id }, orderBy: [{ paymentDate: 'desc' }, { createdAt: 'desc' }] });
  await deleteTransaction(G.id, last.id);
  await flush();
  const after = await view(key, m);
  // Anular el último pago el mismo día lo devuelve a lo que debía antes de ese pago.
  check('PAGO', near(after.owed - after.aFavor, v.owed - v.aFavor + last.amount),
    `${key} ${MES[m]} día ${d}: anula pago de ${last.amount}: debía ${v.owed} → debe ${after.owed} (esperado ${r2(v.owed - v.aFavor + last.amount)})`,
    { contrato: key, mes: m, dia: d });
}

/** Mora: entre d1 y d2 (sin novedades) la deuda crece base × 0,6% × días. */
async function moraEntre(key, m, d1, d2, mesObs = m) {
  // En el mes en curso la mora recién corre después de la gracia efectiva (el 10/1/2026 es
  // sábado: la gracia pasa al lunes 12). Antes de eso no se compara.
  if (mesObs === m && d1 <= graceDay(m)) d1 = graceDay(m) + 1;
  if (d2 <= d1) return;
  setNow(mesObs, d1);
  const v1 = await view(key, m);
  if (!v1 || v1.owed <= 1) return;
  const { base, regla } = await baseEsperada(v1);
  setNow(mesObs, d2);
  const v2 = await view(key, m);
  const crec = r2(v2.owed - v1.owed);
  const esperado = r2(base * RATE * (d2 - d1));
  check('MORA', near(crec, esperado, 0.05 * (d2 - d1) + 0.02),
    `${key} ${MES[m]} (visto ${MES[mesObs]} ${d1}→${d2}): creció ${crec}, esperado ${esperado} (base ${base}: ${regla})`,
    { contrato: key, mes: m, crecio: crec, esperado, base, regla });
}

/** Cierre: pasar a Deuda no cambia lo que se debe. */
async function cerrar(m) {
  setNow(m + 1 > 12 ? 12 : m + 1, 1);
  const before = {}; const salto = {};
  const closeDate = new Date(YEAR, m, 1); // día 1 del mes siguiente
  for (const key of Object.keys(KEYS)) {
    const v = await view(key, m);
    if (!v) continue;
    before[key] = v.owed;
    salto[key] = v.openDebt ? 0 : await saltoDeCierreEsperado(v, closeDate);
  }
  await closeMonth(G.id, m, YEAR);
  await flush();
  for (const key of Object.keys(before)) {
    const v = await view(key, m);
    check('CIERRE', near(v.owed, before[key] + salto[key]),
      `${key} cierre de ${MES[m]}: antes debía ${before[key]}, después ${v.owed} (esperado ${r2(before[key] + salto[key])}; mora sobre mora retroactiva ${salto[key]})`, { contrato: key, mes: m });
  }
}

async function auditar(m) {
  const res = await auditPagos(prisma, { groupId: G.id });
  const lines = res.flatMap((r) => r.issues.map((i) => `${r.contrato} ${r.periodo} [${i.code}] ${i.msg}`));
  check('RECIBOS', lines.length === 0, `auditoría de recibos a fin de ${MES[m]}: ${lines.length} hallazgos\n      ${lines.slice(0, 8).join('\n      ')}`);
}

// ─── Armado de los contratos ─────────────────────────────────────────────────────────────
const KEYS = { C1: 1, C2: 1, C3: 1, C4: 1, C5: 1, C6: 1, C7: 1, C8: 1, C9: 1, C10: 1 };

async function crearContrato(key, { rent, months = 12, pagaIva = false, adjustmentIndexId = null }) {
  const property = await createProperty(prisma, G.id, { address: `Calle ${key} 100` });
  const tenant = await createTenant(prisma, G.id, { name: `Inquilino ${key}` });
  const c = await prisma.contract.create({
    data: {
      groupId: G.id, propertyId: property.id, tenantId: tenant.id, contractType: 'INQUILINO',
      startDate: new Date(YEAR, 0, 1, 12), startMonth: 1, durationMonths: months, baseRent: rent,
      pagaIva, punitoryStartDay: 6, punitoryGraceDay: 10, punitoryPercent: RATE,
      ...(adjustmentIndexId ? { adjustmentIndexId, nextAdjustmentMonth: 4 } : {}),
    },
  });
  await prisma.rentHistory.create({ data: { contractId: c.id, effectiveFromMonth: 1, rentAmount: rent, reason: 'INICIAL' } });
  C[key] = c;
  return c;
}

async function main() {
  G = await createGroup(prisma, { name: 'Simulación año completo' });
  for (const [name, category] of [['AGUA', 'SERVICIO'], ['MUNI', 'IMPUESTO'], ['RENTA', 'IMPUESTO'], ['EXPENSAS', 'SERVICIO'],
    ['COCHERA', 'OTROS'], ['LUZ', 'SERVICIO'], ['BONIF', 'BONIFICACION'], ['DESC', 'DESCUENTO']]) {
    types[name] = await prisma.conceptType.create({ data: { groupId: G.id, name, label: name, category } });
  }
  const idx = await prisma.adjustmentIndex.create({ data: { groupId: G.id, name: 'Trimestral', frequencyMonths: 3 } });

  await crearContrato('C1', { rent: 100000 });
  await crearContrato('C2', { rent: 150000 });
  await crearContrato('C3', { rent: 200000 });
  await crearContrato('C4', { rent: 120000, pagaIva: true });
  await crearContrato('C5', { rent: 180000 });
  await crearContrato('C6', { rent: 90000, months: 6 });
  await crearContrato('C7', { rent: 110000, months: 6 });
  await crearContrato('C8', { rent: 130000, adjustmentIndexId: idx.id });
  await crearContrato('C9', { rent: 160000 });
  await crearContrato('C10', { rent: 100000 });

  const svcC10 = {};
  for (let m = 1; m <= 12; m++) {
    console.log(`\n=== ${MES[m]} ${YEAR} ===`);
    setNow(m, 1);
    await getOrCreateMonthlyRecords(G.id, m, YEAR);
    await flush();
    if (m > 1) await cerrar(m - 1);
    setNow(m, 1);

    // Servicios del mes.
    for (const key of ['C2', 'C3', 'C9']) await servicio(key, m, 1, 'AGUA', 10000 + m * 500);
    // C4: un servicio más cada mes y montos que crecen.
    const c4Svcs = ['AGUA', 'MUNI', 'RENTA', 'EXPENSAS', 'LUZ'].slice(0, Math.min(1 + Math.floor((m - 1) / 2), 5));
    for (const [i, name] of c4Svcs.entries()) await servicio('C4', m, 2, name, Math.round((8000 + i * 3000) * (1 + m * 0.05)));
    if (m >= 2 && m <= 4) await servicio('C5', m, 1, 'BONIF', 20000);
    if (m >= 6 && m <= 8) await servicio('C5', m, 1, 'DESC', 15000);
    if (m <= 6) await servicio('C6', m, 1, 'AGUA', 7000 + m * 300);
    if (m <= 6) await servicio('C7', m, 1, 'EXPENSAS', 25000);
    if (m >= 7) await servicio('C7', m, 1, 'EXPENSAS', 28000);
    if (m === 8) await servicio('C8', m, 1, 'COCHERA', 30000);

    // C1: puntual.
    await pagar('C1', m, 5, 'todo', 'TRANSFERENCIA', '(puntual)');
    // C2: todo tarde, con mora.
    await moraEntre('C2', m, 11, 17);
    await pagar('C2', m, 18, 'todo', 'EFECTIVO', '(tarde)');
    // C3: varios pagos parciales, la base de mora se achica en cada uno.
    await pagar('C3', m, 8, (o) => o * 0.3, 'TRANSFERENCIA', '(1/5)');
    await moraEntre('C3', m, 11, 14);
    await pagar('C3', m, 15, (o) => o * 0.3, 'EFECTIVO', '(2/5)');
    await pagar('C3', m, 15, (o) => o * 0.1, 'EFECTIVO', '(3/5, mismo día)');
    await moraEntre('C3', m, 16, 21);
    await pagar('C3', m, 22, (o) => o * 0.5, 'TRANSFERENCIA', '(4/5)');
    await moraEntre('C3', m, 23, 27);
    await pagar('C3', m, 28, 'todo', 'TRANSFERENCIA', '(5/5)');
    // C4: IVA + servicios crecientes; meses impares paga entero el 12, pares en dos partes.
    if (m % 2) await pagar('C4', m, 12, 'todo');
    else { await pagar('C4', m, 9, (o) => o * 0.6); await moraEntre('C4', m, 12, 19); await pagar('C4', m, 20, 'todo'); }
    // C5: bonificación/descuento; paga entero, a veces tarde.
    await pagar('C5', m, m % 3 === 0 ? 16 : 9, 'todo');
    // C6: termina en junio; julio = mes extra sólo de servicios (sin mora); después nada.
    if (m <= 6) await pagar('C6', m, 7, 'todo');
    if (m === 7) { await moraEntre('C6', 7, 11, 20); await pagar('C6', 7, 21, 'todo', 'EFECTIVO', '(mes extra post-vencimiento)'); }
    // C7: deja saldo a favor en junio y se renueva desde julio con +25%.
    if (m < 6) await pagar('C7', m, 8, 'todo');
    if (m === 6) {
      await pagar('C7', 6, 8, (o) => o + 50000, 'TRANSFERENCIA', '(sobrepago: 50.000 a favor)');
      setNow(6, 20);
      const renewed = await callController(contractsController.renewContract, {
        params: { groupId: G.id, id: C.C7.id },
        body: { startDate: '2026-07-01', durationMonths: 6, baseRent: 137500, punitoryStartDay: 6, punitoryPercent: RATE },
        user: { id: null },
      });
      C.C7b = await prisma.contract.findFirst({ where: { renewedFromContractId: C.C7.id } });
      console.log(`  renovación C7 → contrato ${C.C7b?.id} (${C.C7b?.baseRent})`, renewed ? '' : '');
    }
    if (m >= 7) await pagar('C7', m, 10, 'todo');
    // C8: ajustes trimestrales (+10% abr, +12% jul, +8% oct), cochera en agosto.
    await pagar('C8', m, 9, 'todo');
    if ([3, 6, 9].includes(m)) {
      setNow(m, 25);
      await applyAdjustmentToCalendar(G.id, idx.id, { 3: 10, 6: 12, 9: 8 }[m], m + 1, YEAR, C.C8.id);
    }
    // C9: el deudor.
    if (m === 1) await pagar('C9', 1, 9, 'todo');
    if (m === 4) {
      // Abril: paga la mitad de la deuda de febrero (la más vieja).
      await pagar('C9', 2, 15, (o) => o * 0.5, 'TRANSFERENCIA', '(deuda feb, parcial)', 4);
      await moraEntre('C9', 2, 16, 25, 4);
    }
    if (m === 5) await pagarVarios('C9', [2, 3, 4], 5, 12, (o) => o - 60000);
    if (m === 7) {
      await pagar('C9', 5, 5, (o) => o * 0.4, 'EFECTIVO', '(deuda may 1/3)', 7);
      await pagar('C9', 6, 5, 'todo', 'EFECTIVO', '(deuda jun completa)', 7).catch((e) => console.log(`  (orden, esperado: ${e.message})`));
      await pagar('C9', 5, 14, (o) => o * 0.5, 'TRANSFERENCIA', '(deuda may 2/3)', 7);
      await moraEntre('C9', 5, 15, 26, 7);
      await pagar('C9', 5, 27, 'todo', 'EFECTIVO', '(deuda may 3/3)', 7);
      await pagar('C9', 6, 27, 'todo', 'EFECTIVO', '(deuda jun, mismo día)', 7);
      await pagar('C9', 7, 28, 'todo', 'TRANSFERENCIA', '(julio)');
    }
    // Noviembre: primero salda la deuda de octubre (octubre pagó la mitad), después noviembre.
    if (m === 11) {
      await moraEntre('C9', 10, 3, 9, 11);
      await pagar('C9', 10, 10, 'todo', 'TRANSFERENCIA', '(deuda oct)', 11);
    }
    if (m >= 8 && m <= 11) await pagar('C9', m, m % 2 ? 25 : 12, m === 10 || m === 11 ? (o) => o * 0.5 : 'todo');
    // C10: saldo a favor, servicios borrados y recargados, pago anulado, IVA a mitad de mes.
    if (m === 1) await pagar('C10', 1, 5, 300000, 'TRANSFERENCIA', '(sobrepago grande)');
    if (m === 2) { svcC10.agua = await servicio('C10', 2, 12, 'AGUA', 15000); }
    if (m === 3) {
      svcC10.luz = await servicio('C10', 3, 2, 'LUZ', 12000);
      await pagar('C10', 3, 8, (o) => o * 0.5);
      await borrarServicio('C10', 3, 12, svcC10.luz, 'LUZ');
      svcC10.luz = await servicio('C10', 3, 12, 'LUZ', 9000);
      await moraEntre('C10', 3, 13, 18);
      await pagar('C10', 3, 19, 'todo');
    }
    if (m === 4) {
      await pagar('C10', 4, 7, 'todo');
      await anularUltimoPago('C10', 4, 7);
      await pagar('C10', 4, 7, (o) => o * 0.7);
      await moraEntre('C10', 4, 12, 20);
      await pagar('C10', 4, 21, 'todo');
    }
    if (m === 5) {
      await pagar('C10', 5, 8, (o) => o * 0.4);
      await activarIva('C10', 5, 14);
      await moraEntre('C10', 5, 15, 22);
      await pagar('C10', 5, 23, 'todo');
    }
    if (m >= 6) await pagar('C10', m, m % 2 ? 6 : 17, 'todo');

    // Fin de mes: mora de los que deben, auditoría.
    // Ventana sin novedades: C9 paga el 25 en los meses impares (ago–nov).
    await moraEntre('C9', m, m >= 8 && m <= 11 && m % 2 ? 26 : 20, lastDay(m));
    await auditar(m);
  }

  // ─── Cierre del año ─────────────────────────────────────────────────────────────────
  setNow(12, 31);
  console.log('\n=== Balance del año por contrato ===');
  const balance = [];
  for (const key of Object.keys(KEYS)) {
    const ids = [C[key].id, ...(key === 'C7' && C.C7b ? [C.C7b.id] : [])];
    let cargos = 0; let mora = 0; let debe = 0;
    for (let m = 1; m <= 12; m++) {
      const v = await view(key, m);
      if (!v) continue;
      const r = v.r;
      const iva = r.includeIva ? r.rentAmount * 0.21 : 0;
      cargos += r.rentAmount + r.servicesTotal + iva;
      mora += r.totalPunitoriosHistoricos || 0;
      debe += v.owed;
    }
    const last = await view(key, 12) || await view(key, 7);
    const aFavor = last ? last.aFavor : 0;
    const pagos = (await prisma.paymentTransaction.aggregate({ where: { monthlyRecord: { contractId: { in: ids } } }, _sum: { amount: true } }))._sum.amount || 0;
    const esperado = r2(cargos + mora - debe + aFavor);
    balance.push({ key, pagos: r2(pagos), cargos: r2(cargos), mora: r2(mora), debe: r2(debe), aFavor: r2(aFavor), esperado });
    check('AÑO', near(pagos, esperado, 2),
      `${key}: pagó ${r2(pagos)} = cargos ${r2(cargos)} + mora ${r2(mora)} − debe ${r2(debe)} + a favor ${r2(aFavor)} → ${esperado}`, { contrato: key });
  }
  console.log('\n=== Liquidación: Σ meses = Σ recibos y = pestaña Pagos ===');
  let sumRep = 0;
  for (let m = 1; m <= 12; m++) {
    const rows = await getLiquidacionPorFecha(G.id, m, YEAR, {});
    const t = computeGrandTotalsPorFecha(rows);
    const hist = await getPaymentHistory(G.id, { month: m, year: YEAR });
    check('LIQUIDACION', near(t.grandTotal, hist.totalAmount, 0.02), `${MES[m]}: Liquidación ${t.grandTotal} vs pestaña Pagos ${hist.totalAmount}`);
    sumRep += t.grandTotal;
  }
  const all = (await prisma.paymentTransaction.aggregate({ where: { groupId: G.id }, _sum: { amount: true } }))._sum.amount || 0;
  check('LIQUIDACION', near(sumRep, all, 0.02), `Σ Liquidación del año ${r2(sumRep)} vs Σ recibos ${r2(all)}`);

  const out = { checks, fallas, balance, log };
  const file = path.join(process.env.SIM_OUT || '/tmp', 'anio-completo.json');
  fs.writeFileSync(file, JSON.stringify(out, null, 1));
  console.log(`\nCHECKS: ${checks.ok} ok, ${checks.fail} fallas · resultado en ${file}`);
  if (!process.env.KEEP_GROUP) await cleanupGroup(prisma, G.id);
  await prisma.$disconnect();
}

main().catch(async (e) => { console.error(e); try { await prisma.$disconnect(); } catch (_) { /* */ } process.exit(1); });
