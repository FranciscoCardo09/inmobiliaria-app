#!/usr/bin/env node
/**
 * Reparación de cómo quedaron REPARTIDOS los recibos viejos entre conceptos (auditoría 2026-12-04).
 *
 * Qué arregla (ver scripts/audit-pagos.js): recibos de marzo–agosto 2026 guardados por versiones
 * viejas del motor de cobro con el reparto mal hecho —el IVA como SOBREPAGO, un servicio cargado
 * después del pago cobrado como ALQUILER, servicios cobrados de más porque bajaron después, etc.—.
 *
 * Qué NO cambia (por construcción):
 *   - el monto de ningún recibo, ni `amountPaid`, ni saldos, ni estados;
 *   - la mora cobrada (concepto PUNITORIOS) ni el saldo a favor usado (A_FAVOR);
 *   - las líneas informativas de descuento/bonificación.
 * Sólo vuelve a repartir, recibo por recibo y en el orden en que se cargaron, la plata que NO fue
 * mora entre servicios → alquiler → IVA (la misma regla del cobro), con el saldo a favor del mes
 * anterior como plata del primer pago; lo que sobra queda como SOBREPAGO. Control Mensual no cambia
 * (sólo usa montos y PUNITORIOS): el script lo verifica antes de escribir.
 *
 * Sólo toca meses SIN Deuda (sus recibos no tienen espejos de pagos de deuda) y con hallazgos de
 * la auditoría (A2/A6/A9).
 *
 *   TZ=UTC DATABASE_URL=... node scripts/repair-conceptos-pagos.js            # prueba: muestra antes/después
 *   TZ=UTC DATABASE_URL=... node scripts/repair-conceptos-pagos.js --apply    # escribe
 */
'use strict';

if (process.env.TZ !== 'UTC') {
  console.error('ABORTADO: correr con TZ=UTC (igual que producción).');
  process.exit(2);
}
const APPLY = process.argv.includes('--apply');
const prisma = require('../src/lib/prisma');
const { auditPagos } = require('../src/utils/auditPagos');
const { computeOwed, applyCascade, RENT_TYPES, DISCOUNT_CATS } = require('../src/utils/paymentCoverage');
const { computeRecordLiveFigures } = require('../src/services/monthlyRecordService');
const { getHolidaysForYear } = require('../src/utils/punitory');
const { formatServiceLabel } = require('../src/utils/serviceLabel');

const r2 = (n) => Math.round((n || 0) * 100) / 100;
const fmt = (cs) => cs.map((c) => `${c.type}:${r2(c.amount)}`).join(', ');

/** Nuevo reparto de los recibos de un mes. Devuelve [{ tx, before, after }] sólo de los que cambian. */
const resplit = (record) => {
  const iva = record.includeIva ? r2((record.rentAmount || 0) * 0.21) : 0;
  const owed = computeOwed(record, iva);
  const rem = { services: owed.services.map((s) => ({ ...s })), rent: owed.rent, iva: owed.iva };
  const discountNames = new Set((record.services || []).filter((s) => DISCOUNT_CATS.has(s.conceptType?.category)).map((s) => s.conceptType?.name));
  // Saldo a favor del mes anterior = plata del primer pago (regla Biassi).
  applyCascade(rem, Math.max(record.previousBalance || 0, 0));
  const changes = [];
  const txs = [...record.transactions].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  for (const t of txs) {
    const keep = t.concepts.filter((c) => c.type === 'A_FAVOR' || c.type === 'PUNITORIOS' || discountNames.has(c.type) || c.type === 'DESCUENTO' || c.type === 'BONIFICACION');
    const pun = keep.filter((c) => c.type === 'PUNITORIOS').reduce((s, c) => s + c.amount, 0);
    const rentType = t.concepts.find((c) => RENT_TYPES.has(c.type) && c.type !== 'ALQUILER_DEUDA')?.type || 'ALQUILER';
    const cash = r2((t.amount || 0) - pun);
    const { applied, left } = applyCascade(rem, cash);
    const fresh = [];
    applied.services.forEach((a, i) => {
      if (a > 0.005) fresh.push({ type: rem.services[i].name, amount: a, description: formatServiceLabel(rem.services[i].service) });
    });
    if (applied.rent > 0.005) fresh.push({ type: rentType, amount: applied.rent, description: `Alquiler mes ${record.monthNumber}` });
    if (applied.iva > 0.005) fresh.push({ type: 'IVA', amount: applied.iva, description: 'IVA 21% sobre alquiler' });
    if (left > 0.01) fresh.push({ type: 'SOBREPAGO', amount: left, description: 'Pago en exceso (a favor próximo mes)' });
    // Guarda dura: el reparto nuevo + la mora tiene que dar EXACTAMENTE el monto del recibo.
    const total = r2(fresh.reduce((s, c) => s + c.amount, 0) + pun);
    if (Math.abs(total - (t.amount || 0)) > 0.01) {
      throw new Error(`reparto que no cuadra en el recibo ${t.id}: ${total} ≠ ${t.amount}`);
    }
    const after = [...keep.filter((c) => c.type === 'A_FAVOR'), ...fresh, ...keep.filter((c) => c.type !== 'A_FAVOR')];
    const key = (cs) => cs.filter((c) => !keep.includes(c)).map((c) => `${c.type}:${r2(c.amount)}`).sort().join('|');
    if (key(t.concepts) !== key(after)) changes.push({ tx: t, before: t.concepts, after: fresh });
  }
  return changes;
};

(async () => {
  const flagged = await auditPagos(prisma, { withLive: true });
  const ids = flagged.filter((r) => r.issues.some((i) => ['A2', 'A6', 'A9'].includes(i.code))).map((r) => r.recordId);
  const records = await prisma.monthlyRecord.findMany({
    where: { id: { in: ids }, debt: { is: null } },
    include: {
      services: { include: { conceptType: true } },
      transactions: { include: { concepts: true } },
      contract: { include: { property: { select: { address: true } } } },
      debt: { include: { payments: true } },
    },
  });
  console.log(`Meses con hallazgos: ${ids.length} · sin Deuda (se reparan): ${records.length}${APPLY ? '' : '  [PRUEBA: no se escribe nada]'}`);
  let nTx = 0;
  for (const rec of records) {
    const changes = resplit(rec);
    if (!changes.length) continue;
    // Guarda: Control Mensual tiene que dar EXACTAMENTE lo mismo con el reparto nuevo.
    const holidays = await getHolidaysForYear(rec.periodYear);
    const before = await computeRecordLiveFigures(rec, rec.contract, holidays);
    const simulated = {
      ...rec,
      transactions: rec.transactions.map((t) => {
        const ch = changes.find((c) => c.tx.id === t.id);
        if (!ch) return t;
        const keep = t.concepts.filter((c) => !ch.before.includes(c) || c.type === 'A_FAVOR' || c.type === 'PUNITORIOS');
        return { ...t, concepts: [...keep.filter((c) => c.type === 'A_FAVOR' || c.type === 'PUNITORIOS'), ...ch.after] };
      }),
    };
    const after = await computeRecordLiveFigures(simulated, rec.contract, holidays);
    if (Math.abs(before.balanceReal - after.balanceReal) > 0.01 || Math.abs(before.totalMes - after.totalMes) > 0.01) {
      console.log(`  SALTEADO ${rec.contract.property.address} ${rec.periodMonth}/${rec.periodYear}: cambiaría Control Mensual`);
      continue;
    }
    console.log(`\n${rec.contract.property.address} · ${rec.periodMonth}/${rec.periodYear}`);
    for (const { tx, before: b, after: a } of changes) {
      nTx += 1;
      const keepTypes = new Set(['A_FAVOR', 'PUNITORIOS']);
      console.log(`  recibo ${new Date(tx.paymentDate).toISOString().slice(0, 10)} $${tx.amount}`);
      console.log(`    antes:   ${fmt(b.filter((c) => !keepTypes.has(c.type)))}`);
      console.log(`    después: ${fmt(a)}`);
      if (APPLY) {
        await prisma.$transaction(async (db) => {
          await db.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext('${rec.contractId}'))`);
          const toDelete = b.filter((c) => !keepTypes.has(c.type) && !(c.amount < 0)).map((c) => c.id);
          await db.transactionConcept.deleteMany({ where: { id: { in: toDelete } } });
          await db.transactionConcept.createMany({ data: a.map((c) => ({ ...c, transactionId: tx.id })) });
        });
      }
    }
  }
  console.log(`\nRecibos ${APPLY ? 'reparados' : 'a reparar'}: ${nTx}`);
  await prisma.$disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
