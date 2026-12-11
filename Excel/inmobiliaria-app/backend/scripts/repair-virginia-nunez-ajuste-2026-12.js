/**
 * Reparación de un solo uso — Virginia Nuñez: ajuste de alquiler no cargado a tiempo.
 *
 * QUÉ PASÓ
 *   El contrato no tuvo cargado el ajuste de alquiler a tiempo, así que ago–nov 2026
 *   se cobraron con el alquiler anterior. Diferencias impagas (según el usuario):
 *     - ago, sep, oct: alquiler correcto $690.800 → pendiente total $122.400
 *     - nov: alquiler correcto $731.390 → pendiente $81.390
 *   Diciembre 2026 debe quedar en $731.390.
 *
 * POR QUÉ NO SE CORRIGE "HACIA ATRÁS"
 *   El alquiler de cada mes sale de la última fila de rent_history con
 *   effectiveFromMonth <= mes. Tocar filas anteriores o baseRent reescribiría meses
 *   ya pagados (aparecerían deudas o saldos a favor fantasma). Por eso este script
 *   solo agrega una fila en DICIEMBRE y deja intactos ago–nov.
 *
 * QUÉ HACE ESTE SCRIPT
 *   1. Ubica el contrato activo de Virginia Nuñez (aborta si no hay exactamente 1).
 *   2. Guardas: ago–nov con pagos registrados; diciembre sin pagos, sin transacciones,
 *      sin Deuda, sin filas de alquiler posteriores y sin servicio de ajuste ya cargado.
 *   3. rent_history: fila AJUSTE_MANUAL en diciembre con $731.390 (si falta).
 *   4. Contrato: baseRent = $731.390. No cambia nextAdjustmentMonth ni el índice.
 *   5. Servicio "Ajuste alquiler impago" por $203.790 en diciembre
 *      (dif. ago–oct $122.400 + nov $81.390). Se agrega con addService, igual que la UI.
 *      El monto y las cuotas se ajustan después desde la app.
 *   6. Resincroniza rentAmount de diciembre con calculateRentForMonth y recalcula.
 *
 * Uso (siempre en UTC, la producción corre en UTC):
 *   TZ=UTC DATABASE_URL=<prod> node scripts/repair-virginia-nunez-ajuste-2026-12.js           # dry-run
 *   TZ=UTC DATABASE_URL=<prod> node scripts/repair-virginia-nunez-ajuste-2026-12.js --apply
 */
const prisma = require('../src/lib/prisma');
const { calculateRentForMonth, recalculateMultipleRecords } = require('../src/services/monthlyRecordService');
const { addService } = require('../src/services/monthlyServiceService');

if (process.env.TZ !== 'UTC') {
  console.error('ABORTA: correr con TZ=UTC (producción corre en UTC).');
  process.exit(1);
}

const APPLY = process.argv.includes('--apply');
const r2 = (n) => Math.round(n * 100) / 100;
const norm = (s) => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

const ALQUILER_NUEVO = 731390;
const PERIODO_DIF = [
  { m: 8, y: 2026, label: 'ago 2026' },
  { m: 9, y: 2026, label: 'sep 2026' },
  { m: 10, y: 2026, label: 'oct 2026' },
  { m: 11, y: 2026, label: 'nov 2026' },
];
const DIF_AGO_OCT = 122400;
const DIF_NOV = 81390;
const MONTO_SERVICIO = DIF_AGO_OCT + DIF_NOV; // 203.790
const CONCEPT_NAME = 'AJUSTE_ALQUILER_IMPAGO';
const CONCEPT_LABEL = 'Ajuste alquiler impago';
const DESCRIPCION = `Dif. alquiler ago–oct 2026 $${DIF_AGO_OCT} + nov 2026 $${DIF_NOV} (ajuste no cargado a tiempo)`;

const SNAPSHOT = {
  select: {
    id: true, monthNumber: true, periodMonth: true, periodYear: true,
    rentAmount: true, ivaAmount: true, includeIva: true, servicesTotal: true, previousBalance: true,
    punitoryAmount: true, totalDue: true, amountPaid: true, balance: true, status: true,
  },
};

const snapshot = (contractId) => prisma.monthlyRecord.findMany({
  ...SNAPSHOT,
  where: { contractId },
  orderBy: { monthNumber: 'asc' },
});

const show = (rows, resaltar) => {
  for (const r of rows) {
    const mark = resaltar && r.id === resaltar ? '*' : ' ';
    console.log(
      `  ${mark} [${String(r.periodMonth).padStart(2, '0')}/${r.periodYear}] mes#${String(r.monthNumber).padStart(2)}` +
      ` rent=${r2(r.rentAmount)} svc=${r2(r.servicesTotal)} prevBal=${r2(r.previousBalance)}` +
      ` punit=${r2(r.punitoryAmount)} totalDue=${r2(r.totalDue)} paid=${r2(r.amountPaid)}` +
      ` balance=${r2(r.balance)} ${r.status}`
    );
  }
};

async function findContract() {
  const candidatos = await prisma.contract.findMany({
    where: {
      active: true,
      OR: [
        { tenant: { name: { contains: 'virginia', mode: 'insensitive' } } },
        { contractTenants: { some: { tenant: { name: { contains: 'virginia', mode: 'insensitive' } } } } },
      ],
    },
    include: {
      tenant: { select: { name: true } },
      contractTenants: { include: { tenant: { select: { name: true } } } },
      property: { select: { address: true } },
      adjustmentIndex: { select: { name: true, frequencyMonths: true } },
    },
  });
  const matches = candidatos.filter((c) =>
    [c.tenant?.name, ...c.contractTenants.map((ct) => ct.tenant?.name)]
      .some((n) => norm(n).includes('virginia') && norm(n).includes('nunez'))
  );
  if (matches.length !== 1) {
    throw new Error(`ABORTA: se encontraron ${matches.length} contratos activos de Virginia Nuñez (se esperaba 1)`);
  }
  return matches[0];
}

async function main() {
  const contract = await findContract();

  console.log(`${'='.repeat(80)}`);
  console.log(`${contract.tenant?.name} — ${contract.property.address}`);
  console.log(`${'='.repeat(80)}`);
  console.log(`  contrato=${contract.id} | índice: ${contract.adjustmentIndex?.name} (freq=${contract.adjustmentIndex?.frequencyMonths})` +
    ` | startMonth=${contract.startMonth} | baseRent=${contract.baseRent} | nextAdjustmentMonth=${contract.nextAdjustmentMonth}`);

  const before = await snapshot(contract.id);
  console.log('\nANTES:');
  show(before);

  // --- Guarda 1: diciembre 2026 debe existir y estar sin cobros ni Deuda
  const dic = await prisma.monthlyRecord.findFirst({
    where: { contractId: contract.id, periodMonth: 12, periodYear: 2026 },
    include: { transactions: { select: { id: true } }, debt: { select: { id: true, status: true } } },
  });
  if (!dic) throw new Error('ABORTA: no existe el registro de diciembre 2026. Abrirlo en la app primero.');
  if (dic.amountPaid > 0 || dic.transactions.length || dic.debt) {
    throw new Error(`ABORTA: diciembre (mes#${dic.monthNumber}) ya tiene cobros o Deuda (paid=${dic.amountPaid}, tx=${dic.transactions.length}, deuda=${!!dic.debt})`);
  }

  // --- Guarda 2: ago–nov deben existir y tener pagos (no se tocan)
  for (const p of PERIODO_DIF) {
    const rec = before.find((r) => r.periodMonth === p.m && r.periodYear === p.y);
    if (!rec) throw new Error(`ABORTA: falta el registro de ${p.label}`);
    if (!(rec.amountPaid > 0 || rec.status === 'COMPLETE')) {
      throw new Error(`ABORTA: ${p.label} no tiene pagos registrados; revisar antes de tocar nada`);
    }
  }

  // --- Guarda 3: historial de alquiler
  const history = await prisma.rentHistory.findMany({
    where: { contractId: contract.id },
    orderBy: [{ effectiveFromMonth: 'asc' }, { createdAt: 'asc' }],
  });
  console.log('\nrent_history actual:');
  for (const h of history) {
    console.log(`  mes#${String(h.effectiveFromMonth).padStart(2)} $${h.rentAmount} ${h.reason} ${h.adjustmentPercent ?? ''}% (creada ${h.createdAt.toISOString().slice(0, 19)})`);
  }
  const posteriores = history.filter((h) => h.effectiveFromMonth > dic.monthNumber);
  if (posteriores.length) {
    throw new Error(`ABORTA: hay filas de alquiler posteriores a diciembre (mes#${posteriores.map((h) => h.effectiveFromMonth).join(', ')}); revisar`);
  }
  const enDic = history.find((h) => h.effectiveFromMonth === dic.monthNumber);
  if (enDic && enDic.rentAmount !== ALQUILER_NUEVO) {
    throw new Error(`ABORTA: diciembre ya tiene fila de alquiler con $${enDic.rentAmount} (no es $${ALQUILER_NUEVO})`);
  }
  const necesitaFila = !enDic;

  // --- Guarda 4: no duplicar el servicio
  const yaServicio = await prisma.monthlyService.findFirst({
    where: { monthlyRecordId: dic.id, conceptType: { name: CONCEPT_NAME } },
  });
  if (yaServicio) {
    throw new Error(`ABORTA: diciembre ya tiene el servicio "${CONCEPT_NAME}" por $${yaServicio.amount}`);
  }

  const rentActual = await calculateRentForMonth(contract, dic.monthNumber);
  const ivaNuevo = dic.includeIva ? ALQUILER_NUEVO * 0.21 : 0;
  const concepto = await prisma.conceptType.findUnique({
    where: { groupId_name: { groupId: contract.groupId, name: CONCEPT_NAME } },
  });

  console.log('\nPLAN:');
  console.log(`  1) rent_history: ${necesitaFila ? `agregar mes#${dic.monthNumber} $${ALQUILER_NUEVO} AJUSTE_MANUAL` : 'ya existe, sin cambios'}`);
  console.log(`  2) baseRent: ${contract.baseRent} -> ${ALQUILER_NUEVO} (nextAdjustmentMonth sin cambios: ${contract.nextAdjustmentMonth})`);
  console.log(`  3) rentAmount dic mes#${dic.monthNumber}: ${r2(dic.rentAmount)} -> ${r2(ALQUILER_NUEVO)} (calculateRentForMonth hoy da ${r2(rentActual)})`);
  console.log(`  4) servicio "${CONCEPT_LABEL}" en dic: $${MONTO_SERVICIO} (${concepto ? 'ConceptType existente' : 'se crea ConceptType'})`);
  console.log(`     ${DESCRIPCION}`);

  if (!APPLY) {
    console.log('\nDRY-RUN: no se escribió nada. Volvé a correr con --apply para aplicar.');
    return;
  }

  // --- 1) Fila de alquiler en diciembre
  if (necesitaFila) {
    await prisma.rentHistory.create({
      data: {
        contractId: contract.id,
        effectiveFromMonth: dic.monthNumber,
        rentAmount: ALQUILER_NUEVO,
        adjustmentPercent: null,
        reason: 'AJUSTE_MANUAL',
      },
    });
    console.log(`  [1/5] rent_history mes#${dic.monthNumber} = $${ALQUILER_NUEVO}`);
  }

  // --- 2) baseRent del contrato (no toca nextAdjustmentMonth ni el índice)
  await prisma.contract.update({ where: { id: contract.id }, data: { baseRent: ALQUILER_NUEVO } });
  console.log(`  [2/5] baseRent = $${ALQUILER_NUEVO}`);

  // --- 3) rentAmount de diciembre desde la misma función que usa la app
  const rentNuevo = await calculateRentForMonth(contract, dic.monthNumber);
  await prisma.monthlyRecord.update({
    where: { id: dic.id },
    data: { rentAmount: rentNuevo, ivaAmount: dic.includeIva ? rentNuevo * 0.21 : 0 },
  });
  console.log(`  [3/5] rentAmount dic = $${rentNuevo} (iva ${r2(ivaNuevo)})`);

  // --- 4) Servicio de ajuste impago (addService liquida deuda igual que la UI)
  const ct = await prisma.conceptType.upsert({
    where: { groupId_name: { groupId: contract.groupId, name: CONCEPT_NAME } },
    update: {},
    create: {
      groupId: contract.groupId,
      name: CONCEPT_NAME,
      label: CONCEPT_LABEL,
      category: 'OTROS',
      description: 'Diferencia de alquiler impaga por ajuste no cargado a tiempo',
    },
  });
  await addService(dic.id, ct.id, MONTO_SERVICIO, DESCRIPCION);
  console.log(`  [4/5] servicio "${CONCEPT_LABEL}" $${MONTO_SERVICIO} en dic`);

  // --- 5) Cascada de totales
  await recalculateMultipleRecords([dic.id], null, true);
  console.log(`  [5/5] recálculo desde diciembre`);

  const after = await snapshot(contract.id);
  console.log('\nDESPUES:');
  show(after, dic.id);

  // --- Post-condiciones
  const problems = [];
  for (const b of before) {
    if (b.id === dic.id) continue;
    const a = after.find((x) => x.id === b.id);
    for (const k of ['rentAmount', 'totalDue', 'balance', 'amountPaid', 'servicesTotal']) {
      if (r2(a[k]) !== r2(b[k])) problems.push(`mes#${b.monthNumber} ${k} cambió ${r2(b[k])} -> ${r2(a[k])}`);
    }
  }
  const dicDespues = after.find((x) => x.id === dic.id);
  if (r2(dicDespues.rentAmount) !== ALQUILER_NUEVO) problems.push(`dic rent=${r2(dicDespues.rentAmount)} (esperado ${ALQUILER_NUEVO})`);
  if (r2(dicDespues.servicesTotal - dic.servicesTotal) !== MONTO_SERVICIO) {
    problems.push(`dic servicesTotal subió ${r2(dicDespues.servicesTotal - dic.servicesTotal)} (esperado ${MONTO_SERVICIO})`);
  }
  const c2 = await prisma.contract.findUnique({ where: { id: contract.id }, select: { baseRent: true, adjustmentIndexId: true } });
  if (c2.baseRent !== ALQUILER_NUEVO) problems.push(`baseRent quedó en ${c2.baseRent}`);
  if (c2.adjustmentIndexId !== contract.adjustmentIndexId) problems.push('cambió el índice de ajuste');

  if (problems.length) {
    console.log('\nATENCION:\n  - ' + problems.join('\n  - '));
    process.exitCode = 1;
  } else {
    console.log(`\nOK: ago–nov sin cambios; diciembre en $${ALQUILER_NUEVO} con servicio de $${MONTO_SERVICIO}. ` +
      'Ajustar monto/cuotas del servicio desde la app.');
  }
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
