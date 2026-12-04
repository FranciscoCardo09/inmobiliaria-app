#!/usr/bin/env node
/**
 * Auditoría de la Liquidación por fecha de pago contra Control Mensual y la pestaña Pagos.
 *
 * Para cada grupo y cada mes con recibos:
 *   1. total del reporte = Σ recibos con fecha en el mes (= pestaña Pagos);
 *   2. en cada contrato, los renglones de cada mes suman lo cobrado y los de cada deuda su Debe;
 *   3. Σ de todos los meses = Σ de todos los recibos (ningún peso en dos meses).
 * Y para el mes actual: cada deuda del reporte tiene el mismo "Debe" que Control Mensual.
 * Sale con 1 si encuentra cualquier diferencia de más de $1.
 *
 * ⚠ `getOrCreateMonthlyRecords` ESCRIBE: correr SÓLO sobre una copia local de producción.
 *
 *   DATABASE_URL=postgresql://...@localhost:.../copia TZ=UTC node scripts/check-liquidacion-vs-control.js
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
const { getLiquidacionPorFecha, getPagosDelMes, computeGrandTotalsPorFecha } = require('../src/services/liquidacionPorFecha');
const { getOrCreateMonthlyRecords } = require('../src/services/monthlyRecordService');
const { getTodayLocalString } = require('../src/utils/dateUtils');

const r2 = (n) => Math.round(n * 100) / 100;

(async () => {
  const diffs = [];
  const groups = await prisma.group.findMany({ select: { id: true, name: true } });
  const [ty, tm] = getTodayLocalString().split('-').map(Number);
  for (const g of groups) {
    const range = await prisma.paymentTransaction.aggregate({ where: { groupId: g.id }, _min: { paymentDate: true }, _max: { paymentDate: true }, _sum: { amount: true } });
    if (!range._min.paymentDate) continue;
    const from = new Date(range._min.paymentDate); const to = new Date(range._max.paymentDate);
    let sumMeses = 0;
    for (let k = from.getFullYear() * 12 + from.getMonth(); k <= to.getFullYear() * 12 + to.getMonth(); k++) {
      const year = Math.floor(k / 12); const month = (k % 12) + 1;
      const rows = await getLiquidacionPorFecha(g.id, month, year, {});
      const txs = await getPagosDelMes(g.id, month, year, {});
      const t = computeGrandTotalsPorFecha(rows);
      sumMeses += t.grandTotal;
      const sumTx = r2(txs.reduce((s, x) => s + x.amount, 0));
      if (Math.abs(t.grandTotal - sumTx) > 0.02) diffs.push(`${g.name} ${month}/${year}: total ${t.grandTotal} ≠ recibos ${sumTx}`);
      for (const r of rows) {
        for (const m of r.porMes) {
          const s = r2(m.renglones.reduce((a, l) => a + l.importe, 0));
          if (Math.abs(s - m.subtotal) > 0.02) diffs.push(`${g.name} ${month}/${year} ${r.propiedad.direccion} ${m.periodLabel}: renglones ${s} ≠ cobrado ${m.subtotal}`);
        }
        for (const d of r.deudas) {
          const s = r2(d.renglones.reduce((a, l) => a + l.importe, 0));
          if (Math.abs(s - d.debe) > 0.02) diffs.push(`${g.name} ${month}/${year} ${r.propiedad.direccion} deuda ${d.periodLabel}: renglones ${s} ≠ debe ${d.debe}`);
        }
      }
    }
    if (Math.abs(r2(sumMeses) - r2(range._sum.amount || 0)) > 0.02) diffs.push(`${g.name}: Σ meses ${r2(sumMeses)} ≠ Σ recibos ${r2(range._sum.amount)}`);

    // Debe de cada deuda del mes actual = Control Mensual de ese mes. Primero se "abre" cada mes
    // en Control Mensual (que lo refresca, como al entrar a la pantalla) y después se compara.
    const cmByMonth = new Map();
    for (const r of await getLiquidacionPorFecha(g.id, tm, ty, {})) {
      for (const d of r.deudas) {
        const key = `${d.periodYear}-${d.periodMonth}`;
        if (!cmByMonth.has(key)) cmByMonth.set(key, await getOrCreateMonthlyRecords(g.id, d.periodMonth, d.periodYear));
      }
    }
    cmByMonth.clear();
    const rows = await getLiquidacionPorFecha(g.id, tm, ty, {});
    for (const r of rows) {
      for (const d of r.deudas) {
        const key = `${d.periodYear}-${d.periodMonth}`;
        if (!cmByMonth.has(key)) cmByMonth.set(key, await getOrCreateMonthlyRecords(g.id, d.periodMonth, d.periodYear));
        const c = cmByMonth.get(key).find((x) => x.contractId === r.contractId);
        if (!c) { diffs.push(`${g.name} ${r.propiedad.direccion} ${d.periodLabel}: no está en Control Mensual`); continue; }
        const cmDebe = c.debtInfo && c.debtInfo.status !== 'PAID' ? c.debtInfo.liveCurrentTotal : c.debeNextMonth;
        if (Math.abs(cmDebe - d.debe) > 1) diffs.push(`${g.name} ${r.propiedad.direccion} ${d.periodLabel}: Debe ${d.debe} ≠ Control Mensual ${cmDebe}`);
      }
    }
  }
  if (diffs.length) {
    console.log(`DIFERENCIAS (${diffs.length}):`);
    diffs.forEach((d) => console.log('  - ' + d));
    process.exit(1);
  }
  console.log('OK: Liquidación = recibos del mes = pestaña Pagos, y cada Debe = Control Mensual.');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
