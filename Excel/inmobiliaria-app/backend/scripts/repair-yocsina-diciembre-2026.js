/**
 * Repara DICIEMBRE 2026 de Yocsina 1615 (Asociación Civil Compartir): mora por crédito tardío.
 *
 * La transferencia del 17/12/2026 ($2.694.000) pagó la deuda de Noviembre y el sobrante
 * ($1.292.749) pagó Diciembre entero, sin recibo propio. Como el crédito entró después del
 * vencimiento (gracia día 10), Diciembre debe 17 días de mora sobre el alquiler:
 * 1.100.000 × 0,6% × 17 = $112.200, que paga el mismo sobrante (regla confirmada por el usuario
 * 2026-12-21, `moraPorCreditoTardio` en utils/punitory.js). Enero recibe $40.902 a favor en vez
 * de $153.102.
 *
 * Sólo recalcula la cadena de este contrato desde Diciembre (decisión del usuario: Septiembre y
 * Octubre, pagados con el sobrante del 16/10, no se tocan; la regla sólo aplica desde dic-2026).
 *
 * El dry-run hace el recálculo DENTRO de una transacción y la deshace: muestra el resultado
 * exacto sin escribir nada.
 *
 * Uso (desde inmobiliaria-app/backend):
 *   TZ=UTC node scripts/repair-yocsina-diciembre-2026.js           # dry-run
 *   TZ=UTC node scripts/repair-yocsina-diciembre-2026.js --apply
 */
const prisma = require('../src/lib/prisma');
const { recalculateMultipleRecords } = require('../src/services/monthlyRecordService');

const CONTRACT_ID = '8a23b1ff-46f8-4e3e-9714-ed55ce294584';
const APPLY = process.argv.includes('--apply');
const money = (n) => (n == null ? 'null' : `$${Number(n).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const ROLLBACK = 'DRY_RUN_ROLLBACK';

async function snapshot(db, label) {
  const records = await db.monthlyRecord.findMany({
    where: { contractId: CONTRACT_ID, OR: [{ periodYear: 2026, periodMonth: { gte: 11 } }, { periodYear: 2027, periodMonth: { lte: 2 } }] },
    orderBy: [{ periodYear: 'asc' }, { periodMonth: 'asc' }],
  });
  console.log(`\n=== ${label} ===`);
  for (const r of records) {
    console.log(
      `  ${String(r.periodMonth).padStart(2)}/${r.periodYear}  aFavorAnt=${money(r.previousBalance).padStart(16)}`
      + `  mora=${money(r.punitoryAmount).padStart(14)}  total=${money(r.totalDue).padStart(16)}`
      + `  balance=${money(r.balance).padStart(16)}  ${r.status}`,
    );
  }
}

(async () => {
  // Producción corre en UTC: desde ART el ancla de punitorios no matchea y se cuenta un día de más.
  if (new Date().getTimezoneOffset() !== 0) throw new Error('Correr con TZ=UTC (producción corre en UTC).');

  const dic = await prisma.monthlyRecord.findFirst({
    where: { contractId: CONTRACT_ID, periodMonth: 12, periodYear: 2026 },
    include: { _count: { select: { transactions: true } } },
  });
  if (!dic) throw new Error('No existe el registro de Diciembre 2026.');
  if (dic._count.transactions > 0) throw new Error('Diciembre ya tiene recibos propios: revisar a mano.');

  await snapshot(prisma, 'ANTES');

  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext('${CONTRACT_ID}'))`);
      await recalculateMultipleRecords([dic.id], tx, true);
      await snapshot(tx, APPLY ? 'DESPUÉS' : 'DESPUÉS (dry-run: se deshace)');
      if (!APPLY) throw new Error(ROLLBACK);
    }, { timeout: 30000 });
  } catch (e) {
    if (e.message !== ROLLBACK) throw e;
    console.log('\n[DRY-RUN] No se escribió nada. Volvé a correr con --apply.');
  }
})()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
