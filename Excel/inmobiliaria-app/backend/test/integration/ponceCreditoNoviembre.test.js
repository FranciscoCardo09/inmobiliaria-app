/*
 * Caso Ponce Emilia Roxana (Los Pinos 4171, grupo Habitar), reportado 2026-11-27.
 *
 * Septiembre y Octubre 2026 en Deuda. El 11/11 paga una parte de Septiembre; el 21/11 paga
 * $1.048.400, que salda Septiembre y deja $1.044.253,04 a favor para Octubre. Octubre
 * (alquiler $787.763, sin pagos) tiene que quedar saldado CON su mora calculada al 21/11
 * —el día en que entró la plata— y lo que sobra pasa a Noviembre.
 *
 * Lo que pasó en producción: el pago del 21/11 se cargó, se cargó también (por error) en la
 * deuda de Octubre, y se anuló. Al anular, el recálculo leía el `amountPaid` del mes de Octubre
 * con el pago anulado TODAVÍA adentro: el auto-heal de `calculateDebtPunitory` concluía que el
 * alquiler estaba pagado, la mora en vivo daba $0 y `syncDebtAppliedCreditFromRecord` cerraba la
 * deuda "saldada por crédito" con crédito = sólo el alquiler. La mora ($155.977,07 congelados;
 * $245.782,06 al 21/11) desaparecía y Noviembre heredaba $256.490,04 a favor en vez de
 * $10.707,98. Y como la deuda quedaba PAID con el neto > $1, `reopenDebtIfCreditLost` la tomaba
 * por condonada y no la reabría nunca más.
 *
 * Contra la base real descartable, con el flujo real (getOrCreateMonthlyRecords, closeMonth,
 * payDebt, deleteTransaction, cancelDebtPayment).
 *
 * Run: bash test/integration/run.sh test/integration/ponceCreditoNoviembre.test.js
 */
require('../../sim/clock.js');

const test = require('node:test');
const assert = require('node:assert');
const prisma = require('./prismaClient');
const { createGroup, createProperty, createTenant, cleanupGroup } = require('./fixtures');
const { flushRecalculation } = require('./flush');
const { getOrCreateMonthlyRecords } = require('../../src/services/monthlyRecordService');
const { closeMonth } = require('../../src/services/monthlyCloseService');
const { deleteTransaction } = require('../../src/services/paymentTransactionService');
const { payDebt, cancelDebtPayment, calculateDebtPunitory, computeLiveDebtTotal } = require('../../src/services/debtService');

const RENT = 787763;
const PAY_DATE = '2026-11-21';
// Mora de Octubre al 21/11 sobre el alquiler completo: 52 días × 0,6% × $787.763.
const OCT_MORA_AL_21 = 245782.06;

const near = (a, b, msg, tol = 0.02) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);
const round2 = (n) => Math.round(n * 100) / 100;

test.afterEach(() => global.__clearNow());
test.after(async () => { await prisma.$disconnect(); });

const setNow = (y, m, d) => global.__setNow(y, m, d);
const recordOf = (contractId, m) => prisma.monthlyRecord.findFirst({ where: { contractId, periodMonth: m, periodYear: 2026 } });
const debtOf = (contractId, m) => prisma.debt.findFirst({ where: { contractId, periodMonth: m, periodYear: 2026 } });

async function openMonth(groupId, m) {
  setNow(2026, m, 1);
  await getOrCreateMonthlyRecords(groupId, m, 2026);
  await flushRecalculation(prisma, groupId);
}

/** Septiembre y Octubre en Deuda, sin pagos; Noviembre abierto. Reloj: 27/11/2026. */
async function seedPonce() {
  const group = await createGroup(prisma);
  const property = await createProperty(prisma, group.id);
  const tenant = await createTenant(prisma, group.id);
  const contract = await prisma.contract.create({
    data: {
      groupId: group.id, propertyId: property.id, tenantId: tenant.id, contractType: 'INQUILINO',
      startDate: new Date(2026, 8, 1, 12), startMonth: 1, durationMonths: 24, baseRent: RENT,
      punitoryStartDay: 6, punitoryGraceDay: 10, punitoryPercent: 0.006,
    },
  });
  await prisma.rentHistory.create({ data: { contractId: contract.id, effectiveFromMonth: 1, rentAmount: RENT, reason: 'INICIAL' } });

  await openMonth(group.id, 9);
  await openMonth(group.id, 10);
  await closeMonth(group.id, 9, 2026);
  await openMonth(group.id, 11);
  await closeMonth(group.id, 10, 2026);
  await flushRecalculation(prisma, group.id);
  setNow(2026, 11, 27);
  return { group, contract };
}

const withSeed = (fn) => async () => {
  const s = await seedPonce();
  try { await fn(s); } finally { await cleanupGroup(prisma, s.group.id); }
};

/** Total de la deuda de Septiembre al 21/11 (lo que hay que pagar para saldarla ese día). */
async function sepTotalAt(contractId, date) {
  const sep = await debtOf(contractId, 9);
  const p = await calculateDebtPunitory(sep, date, null, true);
  return round2(p.remainingDebt + (p.unpaidAccumulatedPunitory || 0) + p.amount);
}

/** Paga Septiembre el 21/11 dejando `surplus` a favor para Octubre. */
async function paySepWithSurplus({ group, contract }, surplus) {
  const sep = await debtOf(contract.id, 9);
  const amount = round2((await sepTotalAt(contract.id, PAY_DATE)) + surplus);
  const res = await payDebt(sep.id, amount, PAY_DATE, 'TRANSFERENCIA');
  await flushRecalculation(prisma, group.id);
  assert.strictEqual(res.debt.status, 'PAID', 'Septiembre queda saldado');
  near((await recordOf(contract.id, 9)).balance, surplus, 'Septiembre deja el sobrante a favor');
  return res;
}

async function octSnapshot(contractId) {
  const d = await debtOf(contractId, 10);
  const r = await recordOf(contractId, 10);
  const live = d.status === 'PAID' ? null : (await computeLiveDebtTotal(d, '2026-11-27')).liveCurrentTotal;
  return {
    status: d.status, appliedCredit: d.appliedCredit, accumulatedPunitory: d.accumulatedPunitory,
    amountPaid: d.amountPaid, live, balance: r.balance,
  };
}

// ─── El saldo a favor salda Octubre con la mora AL DÍA DEL PAGO ──────────────

test('el sobrante del 21/11 salda Octubre con la mora al 21/11 y lo que queda pasa a Noviembre', withSeed(async (s) => {
  const SURPLUS = 1044253.04; // el caso real
  await paySepWithSurplus(s, SURPLUS);

  const oct = await debtOf(s.contract.id, 10);
  assert.strictEqual(oct.status, 'PAID', 'Octubre queda saldado por el saldo a favor');
  near(oct.accumulatedPunitory, OCT_MORA_AL_21, 'la mora de Octubre se congela al 21/11, no a hoy (27/11)');
  near(oct.appliedCredit, RENT + OCT_MORA_AL_21, 'el crédito cubre alquiler + mora al 21/11');

  const nov = await recordOf(s.contract.id, 11);
  near(nov.previousBalance, SURPLUS - RENT - OCT_MORA_AL_21, 'Noviembre hereda sólo lo que sobró después de la mora ($10.707,98)');
}));

test('si el sobrante no alcanza, Octubre sigue abierto y la mora sigue corriendo sobre el alquiler completo', withSeed(async (s) => {
  await paySepWithSurplus(s, 900000);

  const oct = await octSnapshot(s.contract.id);
  assert.strictEqual(oct.status, 'OPEN');
  near(oct.appliedCredit, 900000, 'todo el sobrante se aplica a Octubre');
  // 58 días al 27/11 × 0,6% × $787.763 = $274.141,52; total $1.061.904,52 − $900.000.
  near(oct.live, 161904.52, 'Octubre debe alquiler + mora a hoy − crédito');
  near((await recordOf(s.contract.id, 11)).previousBalance, 0, 'Noviembre no hereda nada');
}));

// ─── Cargar y anular un pago en Octubre no puede borrar su mora ──────────────

for (const via of ['historial', 'deudas']) {
  test(`pago cargado por error en Octubre y anulado desde ${via}: Octubre vuelve exactamente a como estaba`, withSeed(async (s) => {
    await paySepWithSurplus(s, 900000);
    const before = await octSnapshot(s.contract.id);
    assert.strictEqual(before.status, 'OPEN');

    const octDebt = await debtOf(s.contract.id, 10);
    const res = await payDebt(octDebt.id, 1048400, PAY_DATE, 'TRANSFERENCIA');
    await flushRecalculation(prisma, s.group.id);
    assert.strictEqual(res.debt.status, 'PAID');

    if (via === 'historial') await deleteTransaction(s.group.id, res.transaction.id);
    else await cancelDebtPayment(octDebt.id, res.payment.id);
    await flushRecalculation(prisma, s.group.id);

    const after = await octSnapshot(s.contract.id);
    assert.strictEqual(after.status, before.status, 'Octubre vuelve a estar abierto (antes quedaba PAID con la mora perdida)');
    near(after.appliedCredit, before.appliedCredit, 'el crédito aplicado no se recorta al alquiler');
    near(after.accumulatedPunitory, before.accumulatedPunitory, 'la mora congelada no cambia');
    near(after.live, before.live, 'Octubre debe lo mismo que antes del pago erróneo');
    near(after.balance, before.balance, 'el saldo del mes vuelve a ser el mismo');
    near((await recordOf(s.contract.id, 11)).previousBalance, 0, 'Noviembre no hereda un saldo a favor fantasma');
  }));
}

test('anular el pago de Septiembre que saldó Octubre con crédito reabre Octubre con su mora', withSeed(async (s) => {
  const res = await paySepWithSurplus(s, 1044253.04);
  assert.strictEqual((await debtOf(s.contract.id, 10)).status, 'PAID');

  await deleteTransaction(s.group.id, res.transaction.id);
  await flushRecalculation(prisma, s.group.id);

  const oct = await octSnapshot(s.contract.id);
  assert.strictEqual(oct.status, 'OPEN', 'sin el crédito, Octubre vuelve a deber');
  near(oct.appliedCredit, 0, 'no le queda crédito aplicado');
  near(oct.live, RENT + 274141.52, 'debe alquiler + mora a hoy');
  near((await recordOf(s.contract.id, 11)).previousBalance, 0, 'Noviembre no hereda nada');
}));
