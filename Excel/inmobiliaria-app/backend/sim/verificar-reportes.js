/*
 * Verifica que la Liquidación de cada mes de la simulación (sim/anio-completo.js, con
 * KEEP_GROUP=1) tenga la FORMA acordada con el usuario (2026-12-04):
 *   F1 los pagos se agrupan por MES DE ORIGEN, en orden, y Σ renglones de cada mes = lo cobrado.
 *   F2 efectivo del MISMO DÍA en un solo renglón; cada transferencia en el suyo.
 *   F3 saldo a favor GENERADO en el mes = Σ SOBREPAGO de los recibos del mes (línea chica).
 *   F4 saldo a favor APLICADO: renglón "Saldo a favor −X" en el detalle del mes que lo usa.
 *   F5 Deudas: todos los meses que debe hasta el mes del reporte, aunque no haya pagado nada,
 *      con el mismo "Debe" que Control Mensual; contratos sin cobros pero con deuda aparecen.
 *   F6 honorarios = % × (alquiler cubierto + mora cobrada), una vez.
 *   F7 Σ del mes = recibos con fecha en el mes; ningún recibo en dos meses.
 * Además genera el PDF de algunos meses para mirarlos.
 *
 *   DATABASE_URL=postgresql://test:test@localhost:55433/inmotest TZ=UTC node -r ./sim/clock.js sim/verificar-reportes.js <carpeta-salida>
 */
'use strict';

const fs = require('fs');
const path = require('path');
const prisma = require('../src/lib/prisma');
const { getLiquidacionPorFecha, getPagosDelMes, computeGrandTotalsPorFecha } = require('../src/services/liquidacionPorFecha');
const { getOrCreateMonthlyRecords } = require('../src/services/monthlyRecordService');
const T = require('../src/services/liquidacionTemplates');

const YEAR = 2026;
const r2 = (n) => Math.round((n || 0) * 100) / 100;
const out = process.argv[2] || '/tmp';
const res = { ok: 0, fail: 0, fallas: [] };
const check = (code, cond, msg) => { if (cond) res.ok += 1; else { res.fail += 1; res.fallas.push(`[${code}] ${msg}`); console.log(`  ✗ [${code}] ${msg}`); } };
const dayKey = (d) => new Date(d).toISOString().slice(0, 10);

(async () => {
  global.__setNow(YEAR, 12, 31);
  const g = await prisma.group.findFirst({ where: { name: 'Simulación año completo' }, orderBy: { createdAt: 'desc' } });
  const seen = new Set();
  for (let m = 1; m <= 12; m++) {
    const rows = await getLiquidacionPorFecha(g.id, m, YEAR, { honorariosPercent: 5 });
    const txs = await getPagosDelMes(g.id, m, YEAR, {});
    const t = computeGrandTotalsPorFecha(rows);
    check('F7', Math.abs(t.grandTotal - r2(txs.reduce((s, x) => s + x.amount, 0))) <= 0.02, `${m}/${YEAR}: total ${t.grandTotal} ≠ recibos del mes`);
    for (const x of txs) { check('F7', !seen.has(x.id), `recibo ${x.id} en dos meses`); seen.add(x.id); }

    const cm = await getOrCreateMonthlyRecords(g.id, m, YEAR);
    for (const row of rows) {
      const who = `${row.propiedad.direccion} ${m}/${YEAR}`;
      const mine = txs.filter((x) => x.monthlyRecord.contractId === row.contractId);
      // F1
      const keys = row.porMes.map((p) => p.periodYear * 12 + p.periodMonth);
      check('F1', keys.every((k, i) => i === 0 || k > keys[i - 1]), `${who}: meses de origen fuera de orden`);
      const origen = new Set(mine.map((x) => x.monthlyRecord.periodYear * 12 + x.monthlyRecord.periodMonth));
      check('F1', origen.size === keys.length && keys.every((k) => origen.has(k)), `${who}: meses de origen ${keys} ≠ los de los recibos ${[...origen]}`);
      for (const p of row.porMes) {
        check('F1', Math.abs(r2(p.renglones.reduce((s, l) => s + l.importe, 0)) - p.subtotal) <= 0.02, `${who} ${p.periodLabel}: renglones ≠ cobrado`);
        const cash = r2(mine.filter((x) => x.monthlyRecord.periodMonth === p.periodMonth && x.monthlyRecord.periodYear === p.periodYear).reduce((s, x) => s + x.amount, 0));
        check('F1', Math.abs(cash - p.subtotal - (p.saldoAFavorGenerado || 0)) <= 0.02, `${who} ${p.periodLabel}: cobrado ${p.subtotal} + a favor ${p.saldoAFavorGenerado} ≠ efectivo ${cash}`);
      }
      // F1b: el "Total <mes>" de cada mes del recuadro = Σ de sus renglones.
      const { liquidacionBox } = require('../src/services/liquidacionPorFecha');
      for (const sec of liquidacionBox(row).secciones) {
        for (const gr of sec.grupos) {
          if (!gr.pie) continue;
          const sl = r2(gr.lineas.reduce((a, l) => a + l.importe, 0));
          check('F1', Math.abs(sl - gr.pie.importe) <= 0.02, `${who} ${gr.titulo}: "${gr.pie.texto}" ${gr.pie.importe} ≠ Σ renglones ${sl}`);
        }
      }
      // F2
      const efDias = mine.filter((x) => x.paymentMethod === 'EFECTIVO').map((x) => dayKey(x.paymentDate));
      const efRows = row.pagos.filter((p) => p.metodo === 'EFECTIVO');
      check('F2', efRows.length === new Set(efDias).size, `${who}: ${efRows.length} renglones de efectivo para ${new Set(efDias).size} días`);
      check('F2', row.pagos.filter((p) => p.metodo === 'TRANSFERENCIA').length === mine.filter((x) => x.paymentMethod === 'TRANSFERENCIA').length, `${who}: transferencias juntadas`);
      // F3
      const sobre = r2(mine.reduce((s, x) => s + x.concepts.filter((c) => c.type === 'SOBREPAGO').reduce((a, c) => a + c.amount, 0), 0));
      check('F3', Math.abs(sobre - row.saldoAFavorGenerado) <= 0.02, `${who}: saldo a favor generado ${row.saldoAFavorGenerado} ≠ sobrepagos ${sobre}`);
      // F4
      const credito = r2(mine.reduce((s, x) => s + x.concepts.filter((c) => c.type === 'A_FAVOR' && c.amount < 0).reduce((a, c) => a - c.amount, 0), 0));
      if (credito > 0) {
        const lineas = row.porMes.flatMap((p) => p.renglones).filter((l) => l.tipo === 'SALDO_A_FAVOR');
        check('F4', Math.abs(r2(-lineas.reduce((s, l) => s + l.importe, 0)) - credito) <= 0.02, `${who}: saldo a favor aplicado ${credito} sin su renglón "Saldo a favor −X"`);
      }
      // F6
      if (row.honorarios) {
        const base = r2((row.cobrado.alquilerHonorarios ?? row.cobrado.alquiler) + row.cobrado.punitorios);
        check('F6', Math.abs(row.honorarios.montoAlquiler - r2(base * 0.05)) <= 0.02, `${who}: honorarios ${row.honorarios.montoAlquiler} ≠ 5% de ${base}`);
      }
    }
    // F5: para el mes del reporte, cada contrato que debe ese mes en Control Mensual aparece con ese Debe.
    for (const r of cm) {
      const owed = r.debtInfo && r.debtInfo.status !== 'PAID' ? r.debtInfo.liveCurrentTotal : r.debeNextMonth;
      const row = rows.find((x) => x.contractId === r.contractId);
      const d = row?.deudas.find((x) => x.periodMonth === m);
      if (owed > 1) {
        check('F5', !!d, `${r.property?.address} ${m}/${YEAR}: debe ${r2(owed)} en Control Mensual y no figura en Deudas`);
        if (d) check('F5', Math.abs(d.debe - owed) <= 1, `${r.property?.address} ${m}/${YEAR}: Debe ${d.debe} ≠ Control Mensual ${r2(owed)}`);
      } else {
        check('F5', !d, `${r.property?.address} ${m}/${YEAR}: figura en Deudas pero Control Mensual no debe nada`);
      }
    }
    if ([5, 6, 7, 11, 12].includes(m)) fs.writeFileSync(path.join(out, `liq-sim-${m}.pdf`), await T.generateLiquidacionAllPDF(rows));
  }
  console.log(`\nFORMA DE LOS REPORTES: ${res.ok} ok, ${res.fail} fallas`);
  fs.writeFileSync(path.join(out, 'verificar-reportes.json'), JSON.stringify(res, null, 1));
  await prisma.$disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
