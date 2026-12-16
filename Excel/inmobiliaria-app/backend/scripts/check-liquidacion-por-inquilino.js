#!/usr/bin/env node
/**
 * Barrido de SÓLO LECTURA de la Liquidación, inquilino por inquilino.
 *
 * Para cada contrato del grupo y cada mes con cobros en su cadena de renovación, pide la
 * Liquidación seleccionando ese contrato (igual que la pantalla) y compara:
 *   - lo cobrado en el reporte = Σ recibos de la cadena que van a ese mes (`mesLiquidacion`:
 *     por fecha de pago; los adelantos, en el mes que pagan);
 *   - el reporte no puede quedar vacío si hay recibos (caso Chividini nov-2026).
 * Y por grupo y mes, sin filtro: Σ reporte = Σ recibos del grupo.
 *
 * No escribe: usa `soloLectura` (no llama a getOrCreateMonthlyRecords). Seguro sobre producción.
 * Sale con 1 si encuentra diferencias de más de $1.
 *
 *   TZ=UTC DATABASE_URL=... node scripts/check-liquidacion-por-inquilino.js [--grupo=<id>]
 */
'use strict';
if (process.env.TZ !== 'UTC') {
  console.error('ABORTADO: correr con TZ=UTC (igual que producción).');
  process.exit(2);
}
const prisma = require('../src/lib/prisma');
const { getLiquidacionPorFecha, expandRenewalChain, mesLiquidacion } = require('../src/services/liquidacionPorFecha');
const r2 = (n) => Math.round(n * 100) / 100;
const grupoArg = process.argv.find((a) => a.startsWith('--grupo='));
const soloGrupo = grupoArg ? grupoArg.slice('--grupo='.length) : null;
const anioArg = process.argv.find((a) => a.startsWith('--anio='));
const soloAnio = anioArg ? Number(anioArg.slice('--anio='.length)) : null;
const keyOf = (t) => {
  const m = mesLiquidacion(t.paymentDate, t.monthlyRecord.periodMonth, t.monthlyRecord.periodYear);
  return m.year * 12 + m.month - 1;
};
const enAnio = (k) => soloAnio === null || Math.floor(k / 12) === soloAnio;

(async () => {
  const diffs = [];
  let chequeos = 0;
  let conCobros = 0;
  const groups = await prisma.group.findMany({ where: soloGrupo ? { id: soloGrupo } : {}, select: { id: true, name: true } });

  for (const g of groups) {
    const txs = await prisma.paymentTransaction.findMany({
      where: { groupId: g.id },
      select: { amount: true, paymentDate: true, monthlyRecord: { select: { contractId: true, periodMonth: true, periodYear: true } } },
    });
    if (!txs.length) continue;

    // Por contrato y mes: recibos de ese contrato (los pagos viven en el contrato donde se generó el mes).
    const porContrato = new Map();
    const porMesGrupo = new Map();
    for (const t of txs) {
      const cid = t.monthlyRecord.contractId;
      const k = keyOf(t);
      if (!porContrato.has(cid)) porContrato.set(cid, new Map());
      const m = porContrato.get(cid);
      m.set(k, (m.get(k) || 0) + t.amount);
      porMesGrupo.set(k, (porMesGrupo.get(k) || 0) + t.amount);
    }

    const contracts = await prisma.contract.findMany({ where: { groupId: g.id }, select: { id: true, property: { select: { address: true } }, tenant: { select: { name: true } } } });
    const etiqueta = new Map(contracts.map((c) => [c.id, `${c.tenant?.name || 'Sin inquilino'} | ${c.property?.address || ''}`]));

    // 1) Cada contrato seleccionado solo, como en la pantalla.
    for (const c of contracts) {
      const chain = new Set(await expandRenewalChain(g.id, [c.id]));
      const mesesCadena = new Map();
      for (const cid of chain) {
        for (const [k, v] of porContrato.get(cid) || []) mesesCadena.set(k, (mesesCadena.get(k) || 0) + v);
      }
      for (const [k, raw] of mesesCadena) {
        if (!enAnio(k)) continue;
        const year = Math.floor(k / 12);
        const month = (k % 12) + 1;
        const esperado = r2(raw);
        if (esperado <= 0.005) continue;
        chequeos++;
        conCobros++;
        if (chequeos % 25 === 0) console.log(`  … ${chequeos} chequeos`);
        const rows = await getLiquidacionPorFecha(g.id, month, year, { contractIds: [c.id], soloLectura: true });
        const cobrado = r2(rows.reduce((s, r) => s + r.totalCobrado, 0));
        const ref = `${g.name} | ${etiqueta.get(c.id)} | ${month}/${year}`;
        if (!rows.length) diffs.push(`${ref}: reporte VACÍO con recibos por ${esperado}`);
        else if (rows.length > 1) diffs.push(`${ref}: ${rows.length} filas para un mismo inquilino (debe ser una)`);
        else if (rows.some((r) => !chain.has(r.contractId))) diffs.push(`${ref}: el reporte trae contratos fuera de la cadena`);
        else if (Math.abs(cobrado - esperado) > 1) diffs.push(`${ref}: reporte ${cobrado} ≠ recibos ${esperado}`);
      }
    }

    // 2) Sin filtro: el grupo entero por mes.
    for (const [k, raw] of porMesGrupo) {
      if (!enAnio(k)) continue;
      const year = Math.floor(k / 12);
      const month = (k % 12) + 1;
      chequeos++;
      const rows = await getLiquidacionPorFecha(g.id, month, year, { soloLectura: true });
      const cobrado = r2(rows.reduce((s, r) => s + r.totalCobrado, 0));
      if (Math.abs(cobrado - r2(raw)) > 1) diffs.push(`${g.name} | grupo completo | ${month}/${year}: reporte ${cobrado} ≠ recibos ${r2(raw)}`);
    }
    console.log(`… ${g.name}: ${porContrato.size} contratos con recibos (fin de grupo)`);
  }

  console.log(`Chequeos: ${chequeos} (contrato-mes con cobros: ${conCobros})`);
  if (diffs.length) {
    console.log(`DIFERENCIAS (${diffs.length}):`);
    diffs.forEach((d) => console.log('  - ' + d));
    process.exit(1);
  }
  console.log('OK: ningún inquilino pierde pagos en la Liquidación.');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
