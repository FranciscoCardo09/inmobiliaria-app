/*
 * Historial de Pagos de un MES (modal de Control Mensual), caso Azpeitia 1909 P1 DA (2026-12-23).
 *
 * Desde 191b6aa (2026-12-04) `getPaymentHistory` filtra `month/year` por FECHA DE PAGO (bien para la
 * pestaña Pagos). El modal del mes usaba ese filtro con el período: los pagos del mes hechos en otro
 * mes calendario no se listaban ni se podían anular, y "Abonado" no coincidía con la lista.
 * El modal pide ahora por `monthlyRecordId`.
 *
 * Invariante en cada paso: Σ lista del modal = amountPaid = "Abonado" de Control Mensual.
 *
 * Run: bash test/integration/run.sh test/integration/historialPagosDelMes.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const {
  prisma, near, assertAudit, setNow, recordOf, debtOf, openMonth, svc, pay, close, withSeed,
} = require('./pagosHelpers');
const { getOrCreateMonthlyRecords } = require('../../src/services/monthlyRecordService');
const { getPaymentHistory, deleteTransaction } = require('../../src/services/paymentTransactionService');
const { getTransactions } = require('../../src/controllers/paymentTransactionsController');
const { payDebt } = require('../../src/services/debtService');

test.afterEach(() => global.__clearNow());
test.after(async () => { await prisma.$disconnect(); });

const day = (t) => new Date(t.paymentDate).toISOString().slice(0, 10);

/** Lo que ve el usuario: lista del modal y fila de Control Mensual. Verifica que coincidan. */
async function vista(s, m, fechas, step) {
  const rec = await recordOf(s, m);
  // Con el período también presente (lo que mandaba el modal): si se filtrara por fecha, faltarían pagos.
  const hist = await getPaymentHistory(s.group.id, { monthlyRecordId: rec.id, contractId: s.contract.id, month: m, year: 2026 });
  assert.deepStrictEqual(hist.transactions.map(day).sort(), fechas, `pagos listados: ${step}`);
  const suma = hist.transactions.reduce((a, t) => a + t.amount, 0);
  near(suma, rec.amountPaid, `lista = amountPaid: ${step}`);
  near(hist.totalAmount, suma, `total = lista: ${step}`);
  const fila = (await getOrCreateMonthlyRecords(s.group.id, m, 2026)).find((r) => r.contractId === s.contract.id);
  near(fila.totalAbonado, suma, `Abonado de Control Mensual = lista: ${step}`);
  return { ...hist, fila };
}
const txDel = (hist, fecha) => hist.transactions.find((t) => day(t) === fecha);

test('Azpeitia: mes de multa con pagos en dos meses; anular el último y recargar en orden', withSeed(
  { rent: 1183708, services: [{ name: 'EXPENSAS' }] },
  async (s) => {
    await prisma.contract.update({
      where: { id: s.contract.id },
      data: { rescindedAt: new Date(2026, 9, 31, 12), rescissionPenalty: 1065337.2 },
    });
    await openMonth(s, 11);
    await svc(s, 11, 'EXPENSAS', 918670);
    await pay(s, 11, 500000, [2026, 11, 16]);
    await pay(s, 11, 500000, [2026, 12, 14]);
    setNow(2026, 12, 23);
    const antes = await vista(s, 11, ['2026-11-16', '2026-12-14'], 'dos pagos');
    assert.ok(antes.fila.isPenaltyRecord);

    await assert.rejects(pay(s, 11, 600000, [2026, 12, 3]), /anterior al último pago/);

    setNow(2026, 12, 23);
    await deleteTransaction(s.group.id, txDel(antes, '2026-12-14').id);
    const anulado = await vista(s, 11, ['2026-11-16'], 'anulado el 14/12');
    near(anulado.fila.totalAbonado, 500000, 'Abonado baja a 500.000');
    assert.ok(anulado.fila.debeNextMonth >= antes.fila.debeNextMonth + 500000 - 1, 'el Debe sube al menos lo anulado');

    await pay(s, 11, 600000, [2026, 12, 3]);
    await pay(s, 11, 500000, [2026, 12, 14]);
    setNow(2026, 12, 23);
    const final = await vista(s, 11, ['2026-11-16', '2026-12-03', '2026-12-14'], 'recargados en orden');
    near(final.fila.totalAbonado, 1600000, 'Abonado final');
  },
));

test('mes común pagado al mes siguiente: se lista en su mes y se puede anular', withSeed({ rent: 100000 }, async (s) => {
  await openMonth(s, 3);
  await pay(s, 3, 40000, [2026, 3, 8]);
  await pay(s, 3, 30000, [2026, 4, 2]);
  const h = await vista(s, 3, ['2026-03-08', '2026-04-02'], 'pago tardío');
  await deleteTransaction(s.group.id, txDel(h, '2026-04-02').id);
  await vista(s, 3, ['2026-03-08'], 'anulado');
  await assertAudit(s.group.id, 'anulado el pago tardío');
}));

test('mes en Deuda: el pago de deuda se lista en el mes y al anularlo mes y deuda vuelven atrás', withSeed({ rent: 100000 }, async (s) => {
  await openMonth(s, 3);
  await pay(s, 3, 40000, [2026, 3, 8]);
  await close(s, 3);
  setNow(2026, 4, 10);
  const debtBefore = await debtOf(s, 3);
  const before = await vista(s, 3, ['2026-03-08'], 'antes de pagar la deuda');
  await payDebt(debtBefore.id, 25000, '2026-04-10', 'TRANSFERENCIA');
  const h = await vista(s, 3, ['2026-03-08', '2026-04-10'], 'pago de deuda');
  await deleteTransaction(s.group.id, txDel(h, '2026-04-10').id);
  const after = await vista(s, 3, ['2026-03-08'], 'pago de deuda anulado');
  const debtAfter = await debtOf(s, 3);
  for (const k of ['amountPaid', 'accumulatedPunitory', 'unpaidRentAmount']) near(debtAfter[k], debtBefore[k], `deuda.${k}`);
  assert.strictEqual(debtAfter.status, debtBefore.status);
  near(after.fila.debeNextMonth, before.fila.debeNextMonth, 'Debe vuelve al valor previo');
  await assertAudit(s.group.id, 'anulado el pago de deuda');
}));

test('pago adelantado: se lista en el mes que paga; la pestaña Pagos sigue por fecha', withSeed({ rent: 100000 }, async (s) => {
  await openMonth(s, 3);
  await pay(s, 3, 100000, [2026, 3, 5]);
  await openMonth(s, 4);
  await pay(s, 4, 100000, [2026, 3, 30]);
  await vista(s, 4, ['2026-03-30'], 'adelantado');
  await vista(s, 3, ['2026-03-05'], 'marzo no muestra el pago de abril');
  const porFecha = async (m) => (await getPaymentHistory(s.group.id, { month: m, year: 2026 })).transactions.length;
  assert.strictEqual(await porFecha(3), 2);
  assert.strictEqual(await porFecha(4), 0);
}));

test('el endpoint pasa monthlyRecordId, sin tope de 50, y no cruza grupos', withSeed({ rent: 1000000 }, async (s) => {
  await openMonth(s, 3);
  const rec = await recordOf(s, 3);
  await prisma.paymentTransaction.createMany({
    data: Array.from({ length: 55 }, () => ({
      groupId: s.group.id, monthlyRecordId: rec.id, amount: 100, paymentMethod: 'TRANSFERENCIA', paymentDate: new Date(2026, 3, 2, 12),
    })),
  });
  let body;
  const res = { status() { return this; }, json(b) { body = b; } };
  // month/year del período presentes: monthlyRecordId manda.
  await getTransactions({ params: { groupId: s.group.id }, query: { monthlyRecordId: rec.id, month: '3', year: '2026' } }, res, (e) => { throw e; });
  assert.strictEqual(body.data.transactions.length, 55);
  const ajeno = await getPaymentHistory('00000000-0000-0000-0000-000000000000', { monthlyRecordId: rec.id });
  assert.strictEqual(ajeno.transactions.length, 0);
}));
