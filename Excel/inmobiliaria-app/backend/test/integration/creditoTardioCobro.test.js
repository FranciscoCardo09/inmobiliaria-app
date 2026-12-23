/*
 * Caso Airaldi (Diciembre 2026): el pago del 22/12 salda Noviembre y deja $925.558 a favor.
 * Diciembre (alquiler $826.297, vence el 10) tiene 22 días de mora ($109.071,20): el sobrante del
 * crédito paga $99.261 y queda debiendo $9.810,20, más la mora de ese resto desde el 22/12.
 * El modal, Control Mensual, el cobro y el cierre tienen que dar el mismo número.
 *
 * Run: bash test/integration/run.sh test/integration/creditoTardioCobro.test.js
 */
const {
  prisma, near, assertAudit, seed, setNow, recordOf, debtOf, openMonth, cleanupGroup, svc, pay, conceptsOf,
} = require('./pagosHelpers');
const test = require('node:test');
const assert = require('node:assert');
const { flushRecalculation } = require('./flush');
const { getOrCreateMonthlyRecords } = require('../../src/services/monthlyRecordService');
const { closeMonth } = require('../../src/services/monthlyCloseService');
const { calculatePunitoryPreview, deleteTransaction, registerPayment } = require('../../src/services/paymentTransactionService');
const {
  payDebt, calculateDebtPunitory, computeLiveDebtTotal, cancelDebtPayment, forgiveDebt, previewBulkDebtPayment, getUnpaidPeriods,
} = require('../../src/services/debtService');
const { getPagoEfectivoFromRecord } = require('../../src/services/reportDataService');

const RENT = 826297;
const CREDIT = 925558;
const MORA_22 = 109071.2;
const POR_CREDITO = CREDIT - RENT; // 99.261
const DEBE_23 = 9927.92;
const round2 = (n) => Math.round(n * 100) / 100;

test.afterEach(() => global.__clearNow());
test.after(async () => { await prisma.$disconnect(); });

/** Noviembre en Deuda, pagado el 22/12 con `credit` de sobra. Reloj: 23/12/2026. */
const escenario = (credit, fn, opts = {}) => async () => {
  const s = await seed({ rent: RENT, startMonth: 11, terms: { punitoryStartDay: 1 }, services: [{ name: 'EXPENSAS', amount: 0 }], ...opts });
  try {
    await openMonth(s, 11);
    await openMonth(s, 12);
    await closeMonth(s.group.id, 11, 2026);
    await flushRecalculation(prisma, s.group.id);
    setNow(2026, 12, 22);
    const nov = await debtOf(s, 11);
    const p = await calculateDebtPunitory(nov, '2026-12-22', null, true);
    s.novPago = await payDebt(nov.id, round2(p.remainingDebt + (p.unpaidAccumulatedPunitory || 0) + p.amount + credit), '2026-12-22', 'TRANSFERENCIA');
    await flushRecalculation(prisma, s.group.id);
    setNow(2026, 12, 23);
    near((await recordOf(s, 12)).previousBalance, credit, 'crédito que baja a Diciembre');
    await fn(s);
  } finally { await cleanupGroup(prisma, s.group.id); }
};

const control = async (s, m = 12, y = 2026) => (await getOrCreateMonthlyRecords(s.group.id, m, y))[0];
/** Lo que propone el modal (misma cuenta que PaymentRegistrationModal, sin redondear). */
async function modal(s, date) {
  const r = await recordOf(s, 12);
  const p = await calculatePunitoryPreview(r.id, date, s.group.id);
  return round2(r.rentAmount + r.servicesTotal + p.amount + p.punitoryPaidSoFar + (r.ivaAmount || 0) - r.previousBalance - r.amountPaid);
}
async function enero(s) {
  setNow(2027, 1, 1);
  return (await control(s, 1, 2027)).previousBalance;
}
async function cerrarDiciembre(s) {
  setNow(2027, 1, 1);
  await getOrCreateMonthlyRecords(s.group.id, 1, 2027);
  await closeMonth(s.group.id, 12, 2026);
  await flushRecalculation(prisma, s.group.id);
  return debtOf(s, 12);
}
const vivo = async (d, date) => round2((await computeLiveDebtTotal(d, date)).liveCurrentTotal);

test('el modal pide lo mismo que muestra Control Mensual y cobrarlo salda el mes sin crédito fantasma', escenario(CREDIT, async (s) => {
  near((await control(s)).debeNextMonth, DEBE_23, 'Control Mensual');
  near(await modal(s, '2026-12-23'), DEBE_23, 'modal');
  const bulk = await previewBulkDebtPayment(s.group.id, [], '2026-12-23', (await recordOf(s, 12)).id).catch(() => null);
  if (bulk) near(bulk.total, DEBE_23, 'pagar varias');

  const tx = await pay(s, 12, DEBE_23, [2026, 12, 23]);
  near(conceptsOf(tx).PUNITORIOS, DEBE_23, 'todo a punitorios');
  assert.strictEqual(conceptsOf(tx).SOBREPAGO, undefined);
  near(tx.punitoryPaidByCredit, POR_CREDITO, 'mora que pagó el crédito');
  const r = await recordOf(s, 12);
  assert.strictEqual(r.status, 'COMPLETE');
  near(r.balance, 0, 'mes saldado');
  near(await modal(s, '2026-12-23'), 0, 'no queda nada por cobrar');
  await assertAudit(s.group.id, 'cobro');

  const recibo = await getPagoEfectivoFromRecord(s.group.id, r.id);
  near(recibo.total, DEBE_23, 'recibo global');
  near(await enero(s), 0, 'Enero no hereda nada');
}));

test('en dos pagos', escenario(CREDIT, async (s) => {
  await pay(s, 12, 5000, [2026, 12, 23]);
  const falta = round2(DEBE_23 - 5000);
  near(await modal(s, '2026-12-23'), falta, 'resto el mismo día');
  near((await control(s)).debeNextMonth, falta, 'Control Mensual');
  await pay(s, 12, falta, [2026, 12, 23]);
  const r = await recordOf(s, 12);
  assert.strictEqual(r.status, 'COMPLETE');
  near(r.balance, 0, 'mes saldado');
  near(await enero(s), 0, 'Enero');
}));

test('pago de más: a Enero pasa sólo el excedente real', escenario(CREDIT, async (s) => {
  await pay(s, 12, DEBE_23 + 10000, [2026, 12, 23]);
  near(await enero(s), 10000, 'Enero');
}));

test('condonar la mora impaga no devuelve la que ya pagó el crédito', escenario(CREDIT, async (s) => {
  setNow(2026, 12, 23);
  await registerPayment(s.group.id, (await recordOf(s, 12)).id, { paymentDate: '2026-12-23', amount: 100, paymentMethod: 'TRANSFERENCIA', forgivePunitorios: true });
  near(await enero(s), 100, 'sólo los $100');
}));

test('servicio agregado después de cobrar: se debe entero', escenario(CREDIT, async (s) => {
  await pay(s, 12, DEBE_23, [2026, 12, 23]);
  await svc(s, 12, 'EXPENSAS', 20000);
  const r = await recordOf(s, 12);
  near(r.servicesTotal, 20000, 'servicio cargado');
  const c = await control(s);
  assert.ok(c.debeNextMonth >= 20000 - 0.02 && c.debeNextMonth < 20300, `debe el servicio: ${c.debeNextMonth}`);
  near(await modal(s, '2026-12-23'), c.debeNextMonth, 'modal = Control Mensual');
  const tx = await pay(s, 12, c.debeNextMonth, [2026, 12, 23]);
  near(conceptsOf(tx).ALQUILER, 20000, 'el crédito cubre primero servicios: lo que falta es alquiler');
  near((await recordOf(s, 12)).balance, 0, 'saldado');
}));

test('anular el pago del mes, y después el que generó el crédito', escenario(CREDIT, async (s) => {
  const tx = await pay(s, 12, DEBE_23, [2026, 12, 23]);
  await deleteTransaction(s.group.id, tx.id);
  await flushRecalculation(prisma, s.group.id);
  near(await modal(s, '2026-12-23'), DEBE_23, 'vuelve a deber lo mismo');
  await deleteTransaction(s.group.id, s.novPago.transaction.id);
  await flushRecalculation(prisma, s.group.id);
  near((await control(s)).debeNextMonth, RENT * (1 + 0.006 * 23), 'sin crédito debe el mes completo');
}));

test('anular el pago que generó el crédito con Diciembre ya cobrado', escenario(CREDIT, async (s) => {
  await pay(s, 12, DEBE_23, [2026, 12, 23]);
  await deleteTransaction(s.group.id, s.novPago.transaction.id);
  await flushRecalculation(prisma, s.group.id);
  const debe = (await control(s)).debeNextMonth;
  assert.ok(debe >= RENT + MORA_22 - DEBE_23, `debe alquiler y mora: ${debe}`);
}));

test('cierre sin pagar: Deuda sólo por el resto, con mora sólo sobre ese resto', escenario(CREDIT, async (s) => {
  const d = await cerrarDiciembre(s);
  assert.ok(d, 'nace la Deuda');
  // 22/12 → 5/1 ambos inclusive: 15 días sobre 9.810,20.
  near(await vivo(d, '2027-01-05'), 9810.2 * (1 + 0.006 * 15), 'al 5/1');
  assert.ok((await getUnpaidPeriods(s.group.id, s.contract.id)).some((p) => p.id === d.id), 'bloquea el orden');
  setNow(2027, 1, 5);
  near((await control(s)).debeNextMonth, await vivo(d, '2027-01-05'), 'Control Mensual = Deuda');

  const total = await vivo(d, '2027-01-05');
  const res = await payDebt(d.id, total, '2027-01-05', 'TRANSFERENCIA');
  assert.strictEqual(res.debt.status, 'PAID');
  near(conceptsOf((await recordOf(s, 12)).transactions[0]).PUNITORIOS, total, 'a punitorios');
  near((await recordOf(s, 12)).balance, 0, 'mes saldado');
  near((await control(s, 1, 2027)).previousBalance, 0, 'Enero');
  await assertAudit(s.group.id, 'pago de la deuda');

  await cancelDebtPayment(d.id, res.payment.id);
  await flushRecalculation(prisma, s.group.id);
  const d2 = await debtOf(s, 12);
  assert.strictEqual(d2.status, 'OPEN');
  near(await vivo(d2, '2027-01-05'), total, 'anular vuelve al mismo total');
}));

test('deuda: pago parcial, resto y condonación', escenario(CREDIT, async (s) => {
  let d = await cerrarDiciembre(s);
  setNow(2027, 1, 5);
  const total = await vivo(d, '2027-01-05');
  await payDebt(d.id, 4000, '2027-01-05', 'TRANSFERENCIA');
  d = await debtOf(s, 12);
  near(await vivo(d, '2027-01-05'), total - 4000, 'resto');
  near((await control(s)).debeNextMonth, total - 4000, 'Control Mensual');
  await payDebt(d.id, 1000, '2027-01-05', 'TRANSFERENCIA', null, true);
  near((await control(s, 1, 2027)).previousBalance, 1000, 'condonar no devuelve la mora pagada');
}));

test('condonar la deuda entera no deja saldo a favor', escenario(CREDIT, async (s) => {
  const d = await cerrarDiciembre(s);
  setNow(2027, 1, 5);
  await forgiveDebt(d.id);
  assert.strictEqual((await recordOf(s, 12)).status, 'COMPLETE');
  near((await control(s, 1, 2027)).previousBalance, 0, 'Enero');
}));

test('pago parcial y después cierre; anular ese pago vuelve al caso sin pagos', escenario(CREDIT, async (s) => {
  const tx = await pay(s, 12, 5000, [2026, 12, 23]);
  let d = await cerrarDiciembre(s);
  const resto = DEBE_23 - 5000;
  // desde el 23/12 al 5/1, ambos inclusive: 14 días
  near(await vivo(d, '2027-01-05'), resto * (1 + 0.006 * 14), 'al 5/1');
  setNow(2027, 1, 5);
  near((await control(s)).debeNextMonth, await vivo(d, '2027-01-05'), 'Control Mensual = Deuda');
  await deleteTransaction(s.group.id, tx.id);
  await flushRecalculation(prisma, s.group.id);
  d = await debtOf(s, 12);
  near(await vivo(d, '2027-01-05'), 9810.2 * (1 + 0.006 * 15), 'como si no hubiera pagado');
  await payDebt(d.id, await vivo(d, '2027-01-05'), '2027-01-05', 'TRANSFERENCIA');
  near((await control(s, 1, 2027)).previousBalance, 0, 'Enero');
}));

test('pago parcial, cierre y pago del resto: Enero en cero', escenario(CREDIT, async (s) => {
  await pay(s, 12, 5000, [2026, 12, 23]);
  const d = await cerrarDiciembre(s);
  setNow(2027, 1, 5);
  await payDebt(d.id, await vivo(d, '2027-01-05'), '2027-01-05', 'TRANSFERENCIA');
  near((await recordOf(s, 12)).balance, 0, 'Diciembre');
  near((await control(s, 1, 2027)).previousBalance, 0, 'Enero');
}));

test('con la Deuda creada, anular el pago que generó el crédito deja Diciembre completo', escenario(CREDIT, async (s) => {
  await cerrarDiciembre(s);
  setNow(2027, 1, 5);
  await deleteTransaction(s.group.id, s.novPago.transaction.id);
  await flushRecalculation(prisma, s.group.id);
  near(await vivo(await debtOf(s, 12), '2027-01-05'), RENT * (1 + 0.006 * 36), 'alquiler + 36 días');
}));

test('crédito tardío parcial: mora completa hasta el 22/12 y después sólo sobre lo que falta', escenario(500000, async (s) => {
  const esperado = RENT - 500000 + Math.min(MORA_22 + (RENT - 500000) * 0.006 * 2, RENT * 0.006 * 23);
  near((await control(s)).debeNextMonth, esperado, 'Control Mensual');
  near(await modal(s, '2026-12-23'), esperado, 'modal');
  const tx = await pay(s, 12, round2(esperado), [2026, 12, 23]);
  near(conceptsOf(tx).ALQUILER, RENT - 500000, 'alquiler');
  near((await recordOf(s, 12)).balance, 0, 'saldado');
  near(await enero(s), 0, 'Enero');
}));

test('un crédito mínimo nunca encarece el mes', escenario(50, async (s) => {
  near((await control(s)).debeNextMonth, RENT - 50 + RENT * 0.006 * 23, 'misma mora que sin crédito');
}));

test('crédito que alcanza para toda la mora: mes pago y el resto a Enero', escenario(RENT + 150000, async (s) => {
  assert.strictEqual((await recordOf(s, 12)).status, 'COMPLETE');
  near(await enero(s), 150000 - MORA_22, 'Enero');
}));
