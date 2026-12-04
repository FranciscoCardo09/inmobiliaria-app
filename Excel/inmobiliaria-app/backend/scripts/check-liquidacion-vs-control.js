#!/usr/bin/env node
/**
 * Auditoría: la Liquidación dice EXACTAMENTE lo mismo que Control Mensual.
 *
 * Para cada grupo, mes y contrato compara lo que muestra la pantalla de Control
 * Mensual (`getOrCreateMonthlyRecords`) con la fila del reporte de Liquidación
 * (`getLiquidacionesAllContracts`): total del mes, pagado, pendiente, saldo a favor
 * y punitorios. Sale con código 1 si encuentra cualquier diferencia de más de $1.
 *
 * ⚠ `getOrCreateMonthlyRecords` ESCRIBE (crea registros y recalcula), así que esto
 * corre SÓLO contra una copia local de producción, nunca contra la base real:
 *
 *   pg_dump --no-owner --no-acl "$PROD_URL" | psql -d copia_local
 *   DATABASE_URL=postgresql://...@localhost:.../copia_local TZ=UTC \
 *     node scripts/check-liquidacion-vs-control.js [desde=2025-09] [hasta=2027-02]
 *
 * TZ=UTC como el servidor (ver produccion-corre-en-utc): si no, la mora cuenta un día de más.
 */
'use strict';

const url = process.env.DATABASE_URL || '';
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(url)) {
  console.error('ABORTADO: DATABASE_URL no apunta a localhost. Este chequeo escribe; correrlo sólo sobre una copia local.');
  process.exit(2);
}
if (process.env.TZ !== 'UTC') {
  console.error('ABORTADO: correr con TZ=UTC (igual que producción).');
  process.exit(2);
}

const prisma = require('../src/lib/prisma');
const { getLiquidacionesAllContracts } = require('../src/services/reportDataService');
const { getOrCreateMonthlyRecords } = require('../src/services/monthlyRecordService');

const parseYm = (s, def) => {
  const [y, m] = (s || def).split('-').map(Number);
  return y * 12 + (m - 1);
};

(async () => {
  const bounds = await prisma.monthlyRecord.aggregate({ _min: { periodYear: true }, _max: { periodYear: true } });
  const from = parseYm(process.argv[2], `${bounds._min.periodYear || 2025}-01`);
  const to = parseYm(process.argv[3], `${bounds._max.periodYear || 2026}-12`);

  const groups = await prisma.group.findMany({ select: { id: true, name: true } });
  const diffs = [];
  let checked = 0;

  for (const g of groups) {
    for (let k = from; k <= to; k++) {
      const year = Math.floor(k / 12);
      const month = (k % 12) + 1;
      const hasRecords = await prisma.monthlyRecord.count({ where: { groupId: g.id, periodMonth: month, periodYear: year } });
      if (!hasRecords) continue;

      const recs = await getOrCreateMonthlyRecords(g.id, month, year);
      const liq = await getLiquidacionesAllContracts(g.id, month, year, null, { soloConPago: false }, null, null);
      const liqByRecord = new Map(liq.filter((l) => l.monthlyRecordId).map((l) => [l.monthlyRecordId, l]));

      for (const r of recs) {
        checked++;
        const who = `${g.name} ${month}/${year} ${r.property?.address || r.contractId}`;
        const l = liqByRecord.get(r.id);
        if (!l) {
          diffs.push(`${who}: no figura en la Liquidación`);
          continue;
        }
        const cm = {
          total: (r.totalMes ?? r.totalDue) - (r.previousBalance || 0),
          pagado: r.amountPaid,
          pendiente: r.debeNextMonth || 0,
          aFavor: r.aFavorNextMonth || 0,
          punitorios: r.totalPunitoriosHistoricos || r.livePunitoryAmount || 0,
        };
        const lq = {
          total: l.total,
          pagado: l.amountPaid,
          pendiente: l.pendingAmount,
          aFavor: l.saldoAFavor,
          punitorios: l.punitoryAmount,
        };
        for (const key of Object.keys(cm)) {
          if (Math.abs((cm[key] || 0) - (lq[key] || 0)) > 1) {
            diffs.push(`${who}: ${key} Control Mensual ${cm[key]} ≠ Liquidación ${lq[key]}`);
          }
        }
      }
    }
  }

  console.log(`Registros comparados: ${checked}`);
  if (diffs.length) {
    console.log(`DIFERENCIAS (${diffs.length}):`);
    diffs.forEach((d) => console.log('  - ' + d));
    process.exit(1);
  }
  console.log('OK: Liquidación == Control Mensual en todos los meses.');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
