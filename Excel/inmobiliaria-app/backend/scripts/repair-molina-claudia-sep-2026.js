/**
 * Quita el sobrepago fantasma de $19,83 de Molina Maria Claudia (Septiembre 2026).
 *
 * HISTORIA (2026-10-14). Deuda de Septiembre (247e2e5b…): el total al 9/10 era $1.365.737,17.
 * Pago 1 (transferencia) $765.757. Pago 2 (efectivo) cotizaba $599.980,17 pero se cargó
 * $600.000 → $19,83 quedaron como SOBREPAGO y pasaron a Octubre como saldo a favor
 * (previousBalance). Ese saldo no existía: el inquilino pagó justo.
 *
 * Qué hace (sólo estos datos, todo lo demás lo recalcula el motor):
 *   - PaymentTransaction bf4905f7… (efectivo 9/10): amount 600.000 → 599.980,17; se borra su
 *     concepto SOBREPAGO 19,83 (ALQUILER_DEUDA 353.694 + PUNITORIOS 246.286,17 = 599.980,17).
 *   - DebtPayment c53ce37a…: amount 600.000 → 599.980,17.
 *   - Debt 247e2e5b…: amountPaid 1.365.757 → 1.365.737,17.
 *   - Recalcula Septiembre (0d4d9c44…) y Octubre (c5b03ba9…) con el motor (`recalculateMultipleRecords`).
 *
 * Antes de escribir verifica TODOS los valores esperados; si alguno no coincide, aborta sin tocar nada.
 * Por defecto sólo muestra el estado actual y lo que haría. Con --apply escribe.
 *
 * USO (producción corre en UTC):
 *   TZ=UTC node scripts/repair-molina-claudia-sep-2026.js           # dry-run (no escribe)
 *   TZ=UTC node scripts/repair-molina-claudia-sep-2026.js --apply
 */
if (process.env.TZ !== 'UTC') {
  console.error('ABORTADO: correr con TZ=UTC (igual que producción).');
  process.exit(2);
}
const prisma = require('../src/lib/prisma');
const { recalculateMultipleRecords, processDirtyRecords } = require('../src/services/monthlyRecordService');

const APPLY = process.argv.includes('--apply');

const DEBT_ID = '247e2e5b-25fe-4cf0-8f7e-2e7ab85e2d35';
const SEP_RECORD_ID = '0d4d9c44-883e-4cc0-a3fc-382a77d97248';
const OCT_RECORD_ID = 'c5b03ba9-a55c-4c79-81f1-964ea3e4e7fc';
const CASH_TX_ID = 'bf4905f7-ad49-43a3-8881-cd3823e2ad0e';
const CASH_DEBT_PAYMENT_ID = 'c53ce37a-400a-4ffe-915a-c7341549bea2';
const SOBREPAGO_CONCEPT_ID = 'af07f733-8261-4c6d-a37d-3b38f5863f5e';

const OLD_CASH = 600000;
const NEW_CASH = 599980.17;
const OLD_PAID = 1365757;
const NEW_PAID = 1365737.17;
const SOBREPAGO = 19.83;

const eq = (a, b) => Math.abs((a || 0) - b) < 0.005;

function fail(msg) {
  console.error(`ABORTADO, no se escribió nada: ${msg}`);
  process.exit(1);
}

(async () => {
  const debt = await prisma.debt.findUnique({ where: { id: DEBT_ID } });
  if (!debt) fail('no existe la deuda de Septiembre');
  if (!eq(debt.amountPaid, OLD_PAID)) fail(`debt.amountPaid es ${debt.amountPaid}, se esperaba ${OLD_PAID}`);

  const tx = await prisma.paymentTransaction.findUnique({ where: { id: CASH_TX_ID }, include: { concepts: true } });
  if (!tx) fail('no existe la transacción en efectivo');
  if (!eq(tx.amount, OLD_CASH)) fail(`tx.amount es ${tx.amount}, se esperaba ${OLD_CASH}`);
  const sob = tx.concepts.find((c) => c.id === SOBREPAGO_CONCEPT_ID);
  if (!sob || !eq(sob.amount, SOBREPAGO)) fail('no está el concepto SOBREPAGO 19,83 esperado');

  const dp = await prisma.debtPayment.findUnique({ where: { id: CASH_DEBT_PAYMENT_ID } });
  if (!dp || !eq(dp.amount, OLD_CASH)) fail('DebtPayment del efectivo no coincide');

  const sepBefore = await prisma.monthlyRecord.findUnique({ where: { id: SEP_RECORD_ID } });
  const octBefore = await prisma.monthlyRecord.findUnique({ where: { id: OCT_RECORD_ID } });
  if (!sepBefore || !octBefore) fail('no existen los meses de Septiembre/Octubre');
  if (!eq(sepBefore.balance, SOBREPAGO)) fail(`saldo de Septiembre es ${sepBefore.balance}, se esperaba ${SOBREPAGO}`);

  const summary = (label, r) => `${label}: totalDue ${r.totalDue} · pagado ${r.amountPaid} · saldo ${r.balance} · previousBalance ${r.previousBalance} · estado ${r.status}`;
  console.log('ESTADO ACTUAL');
  console.log('  ' + summary('Septiembre', sepBefore));
  console.log('  ' + summary('Octubre   ', octBefore));
  console.log(`  deuda Septiembre: amountPaid ${debt.amountPaid} · estado ${debt.status}`);
  console.log(`  efectivo: ${tx.amount} · conceptos: ${tx.concepts.map((c) => `${c.type}:${c.amount}`).join(' ')}`);

  console.log('\nCAMBIOS PLANEADOS');
  console.log(`  tx ${CASH_TX_ID}: ${OLD_CASH} → ${NEW_CASH}; borrar concepto SOBREPAGO ${SOBREPAGO}`);
  console.log(`  DebtPayment ${CASH_DEBT_PAYMENT_ID}: ${OLD_CASH} → ${NEW_CASH}`);
  console.log(`  Debt ${DEBT_ID}: amountPaid ${OLD_PAID} → ${NEW_PAID}`);
  console.log('  luego recalcula Septiembre y Octubre con el motor');

  if (!APPLY) {
    console.log('\nDry-run: no se escribió nada. Para aplicar: TZ=UTC node scripts/repair-molina-claudia-sep-2026.js --apply');
    await prisma.$disconnect();
    return;
  }

  await prisma.$transaction(async (t) => {
    await t.paymentTransaction.update({ where: { id: CASH_TX_ID }, data: { amount: NEW_CASH } });
    await t.transactionConcept.delete({ where: { id: SOBREPAGO_CONCEPT_ID } });
    await t.debtPayment.update({ where: { id: CASH_DEBT_PAYMENT_ID }, data: { amount: NEW_CASH } });
    await t.debt.update({ where: { id: DEBT_ID }, data: { amountPaid: NEW_PAID } });
  });
  // recalculateMultipleRecords sólo marca los meses como sucios: hay que procesarlos explícitamente.
  await recalculateMultipleRecords([SEP_RECORD_ID, OCT_RECORD_ID]);
  await processDirtyRecords();

  const sepAfter = await prisma.monthlyRecord.findUnique({ where: { id: SEP_RECORD_ID } });
  const octAfter = await prisma.monthlyRecord.findUnique({ where: { id: OCT_RECORD_ID } });
  const debtAfter = await prisma.debt.findUnique({ where: { id: DEBT_ID } });
  console.log('\nRESULTADO');
  console.log('  ' + summary('Septiembre', sepAfter));
  console.log('  ' + summary('Octubre   ', octAfter));
  console.log(`  deuda Septiembre: amountPaid ${debtAfter.amountPaid} · estado ${debtAfter.status}`);
  if (!eq(sepAfter.balance, 0)) console.log('  ATENCIÓN: el saldo de Septiembre no quedó en 0, revisar.');
  if (!eq(octAfter.previousBalance, 0)) console.log('  ATENCIÓN: Octubre todavía arrastra saldo a favor, revisar.');
  await prisma.$disconnect();
})().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
