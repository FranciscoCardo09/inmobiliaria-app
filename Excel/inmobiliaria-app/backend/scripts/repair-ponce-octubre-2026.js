/**
 * Reabre la deuda de OCTUBRE 2026 de Ponce Emilia Roxana (Los Pinos 4171, grupo Habitar) y la
 * vuelve a saldar con el saldo a favor, esta vez con la mora calculada al 21/11.
 *
 * HISTORIA (2026-11-27). El 21/11 pagó $1.048.400: saldó Septiembre y dejó $1.044.253,04 a
 * favor para Octubre. Ese pago se cargó también, por error, en la deuda de Octubre y se anuló.
 * Al anular, el recálculo leía el `amountPaid` del mes de Octubre con el pago anulado todavía
 * adentro: el auto-heal de `calculateDebtPunitory` daba la mora en $0 y
 * `syncDebtAppliedCreditFromRecord` cerró la deuda como saldada por crédito con crédito = sólo
 * el alquiler ($787.763). La mora desapareció y Noviembre heredó $256.490,04 a favor.
 *
 * Los dos errores están arreglados en el código (`preClosePaid` y la fecha del crédito en
 * `_recalculateCore`). Este script sólo devuelve la deuda al estado previo al error (abierta, sin
 * crédito, con la mora congelada al crearla) y recalcula la cadena desde Octubre: el motor la
 * vuelve a saldar solo. No escribe ningún monto a mano.
 *
 * Esperado después: Octubre saldado con mora $245.782,06 (al 21/11), crédito aplicado
 * $1.033.545,06, y Noviembre con $10.707,98 a favor.
 *
 * Requiere el código nuevo desplegado (sin él el recálculo vuelve a calcular la mora a hoy).
 *
 * USO (producción corre en UTC):
 *   TZ=UTC node scripts/repair-ponce-octubre-2026.js           # dry-run
 *   TZ=UTC node scripts/repair-ponce-octubre-2026.js --apply
 */
const prisma = require('../src/lib/prisma');
const { recalculateMultipleRecords } = require('../src/services/monthlyRecordService');

const CONTRACT_ID = 'ae99532f-7700-4517-bf12-3a3d6b650919';
const OCT_RECORD_ID = '1362205a-3a1b-4cbd-8b5a-3700c4d17ddb';
const FROZEN_AT_CREATION = 155977.07; // accumulatedPunitory con el que nació la deuda (02/11)

const APPLY = process.argv.includes('--apply');
const money = (n) => (n == null ? 'null' : `$${Number(n).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);

async function snapshot(label) {
  const records = await prisma.monthlyRecord.findMany({
    where: { contractId: CONTRACT_ID, periodYear: 2026, periodMonth: { in: [9, 10, 11, 12] } },
    orderBy: { periodMonth: 'asc' },
    include: { debt: true },
  });
  console.log(`\n=== ${label} ===`);
  for (const r of records) {
    const d = r.debt;
    console.log(
      `  ${String(r.periodMonth).padStart(2)}/2026  aFavorAnt=${money(r.previousBalance).padStart(16)}`
      + `  total=${money(r.totalDue).padStart(16)}  balance=${money(r.balance).padStart(16)}  mes=${r.status}`
      + (d ? `  deuda=${d.status} crédito=${money(d.appliedCredit)} mora=${money(d.accumulatedPunitory)}` : ''),
    );
  }
}

(async () => {
  if (new Date().getTimezoneOffset() !== 0) {
    throw new Error('Correr con TZ=UTC (producción corre en UTC).');
  }

  await snapshot('ANTES');

  const debt = await prisma.debt.findUnique({ where: { monthlyRecordId: OCT_RECORD_ID } });
  const broken = debt && debt.status === 'PAID' && debt.amountPaid === 0
    && Math.abs(debt.appliedCredit - 787763) < 0.01
    && Math.abs(debt.accumulatedPunitory - FROZEN_AT_CREATION) < 0.01;
  if (!broken) {
    console.log('\nLa deuda de Octubre no está en el estado roto esperado: no se toca nada.');
    return;
  }

  if (!APPLY) {
    console.log('\n[DRY-RUN] Reabriría la deuda de Octubre y recalcularía desde Octubre. Volvé a correr con --apply.');
    return;
  }

  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext('${CONTRACT_ID}'))`);
    await tx.debt.update({
      where: { id: debt.id },
      data: {
        status: 'OPEN',
        appliedCredit: 0,
        accumulatedPunitory: FROZEN_AT_CREATION,
        currentTotal: debt.unpaidRentAmount + debt.unpaidServicesAmount + FROZEN_AT_CREATION,
        closedAt: null,
      },
    });
    await recalculateMultipleRecords([OCT_RECORD_ID], tx, true);
  }, { timeout: 30000 });

  await snapshot('DESPUÉS');
})()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
