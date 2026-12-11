// Reparación de datos: contratos que arrancaron con startMonth 2 por el bug de inicio futuro.
//
// Causa: al dar de alta un contrato con inicio en el futuro, startMonth = mesActual + meses
// de adelanto (ver deriveStartMonth en utils/contractMonth.js). Un contrato que empieza en
// un mes debe tener startMonth 1 en ese mes: el mes de inicio es el mes 1.
//
// Qué hace por contrato (mismo criterio que updateContract al cambiar el cronograma):
//   1. startMonth 2 → 1.
//   2. RentHistory: remapea effectiveFromMonth al nuevo numbering (mismo cálculo que
//      contractsController.updateContract).
//   3. nextAdjustmentMonth: corre un mes igual que el resto del cronograma.
//   4. currentMonth: valor en vivo (el que muestra la UI).
//   5. MonthlyRecord.monthNumber: repairContractRecordMonthNumbers (nunca borra; los
//      registros con plata fuera de rango se reportan, no se tocan).
//
// DRY RUN por defecto. APPLY=1 escribe, dentro de una transacción, y antes guarda un
// backup JSON del estado previo en BACKUP_PATH.
//   TZ=UTC node scripts/repair-start-month-future-start.js            # dry run
//   TZ=UTC APPLY=1 BACKUP_PATH=/ruta/backup.json node scripts/repair-start-month-future-start.js

const fs = require('fs');
const APPLY = process.env.APPLY === '1';
const prisma = require('../src/lib/prisma');
const { getMonthNumber } = require('../src/utils/contractMonth');
const { calculateCurrentContractMonth } = require('../src/utils/dateUtils');
const { repairContractRecordMonthNumbers } = require('../src/services/monthlyRecordService');

const TARGETS = [
  '05046114-7c46-4135-b38b-4ee10d4532ec', // Micaela Sol Cadaillon (inicio 1-nov-2026)
  'fe9ec819-2b9d-47af-9a4f-665556190976', // Molina Villafañe Sabrina Dayana (inicio 1-sep-2026)
  '70a59774-828b-4083-b1fa-4ec6c780bf61', // Bustos Paula (renovado, inicio 1-ago-2026)
  '4654dd54-757e-4dc7-aa68-9b9789aed375', // Alejandra Elizabeth Cardo (inicio 1-nov-2026)
  '9f296a5e-e0f5-42f9-b852-5fe6f8e13c3a', // Jorge Gustavo Olmedo (inicio 1-dic-2026)
  '99e008c3-7da8-4705-bf9f-228e4a6dfc13', // Ana Lucia Espinola (inicio 1-dic-2026)
];

const NEW_START_MONTH = 1;

async function loadTarget(client, id) {
  return client.contract.findUnique({
    where: { id },
    include: {
      tenant: { select: { name: true } },
      rentHistory: true,
      monthlyRecords: { select: { id: true, periodMonth: true, periodYear: true, monthNumber: true, amountPaid: true, isPostExpiry: true, _count: { select: { transactions: true } }, debt: { select: { id: true } } } },
    },
  });
}

// Calcula el plan sin escribir: nuevos valores del contrato, remapeo de historial y registros.
function planFor(c) {
  const oldSm = c.startMonth || 1;
  const newSm = NEW_START_MONTH;
  const delta = newSm - oldSm; // startDate no cambia: el remapeo es un corrimiento constante
  const updated = {
    ...c,
    startMonth: newSm,
    currentMonth: calculateCurrentContractMonth(c.startDate, newSm, c.durationMonths, new Date()),
    nextAdjustmentMonth: c.nextAdjustmentMonth != null ? Math.max(newSm, c.nextAdjustmentMonth + delta) : null,
  };
  const historyChanges = c.rentHistory
    .map((h) => ({ id: h.id, from: h.effectiveFromMonth, to: Math.max(newSm, newSm + (h.effectiveFromMonth - oldSm)), rent: h.rentAmount, reason: h.reason }))
    .filter((h) => h.from !== h.to);
  const recordChanges = c.monthlyRecords
    .map((r) => ({ ...r, target: getMonthNumber(updated, r.periodMonth, r.periodYear) }))
    .filter((r) => r.target !== r.monthNumber);
  return { oldSm, newSm, updated, historyChanges, recordChanges };
}

function fmt(c, p) {
  const lines = [
    `\n${c.tenant?.name?.trim()} [${c.id}] inicio=${c.startDate.toISOString().slice(0, 10)} startMonth ${p.oldSm}→${p.newSm} currentMonth ${c.currentMonth}→${p.updated.currentMonth} nextAdj ${c.nextAdjustmentMonth ?? '-'}→${p.updated.nextAdjustmentMonth ?? '-'}`,
  ];
  for (const h of p.historyChanges) lines.push(`   rentHistory ${h.reason} ${h.from}→${h.to} ($${h.rent})`);
  for (const r of p.recordChanges) lines.push(`   registro ${r.periodMonth}/${r.periodYear} monthNumber ${r.monthNumber}→${r.target}${r.amountPaid > 0 ? ' (con cobro)' : ''}`);
  if (p.historyChanges.length === 0 && p.recordChanges.length === 0) lines.push('   sin cambios en historial ni registros');
  return lines.join('\n');
}

async function main() {
  console.log(APPLY ? '*** MODO APPLY ***' : '*** DRY RUN (sin cambios) ***');

  const before = [];
  for (const id of TARGETS) {
    const c = await loadTarget(prisma, id);
    if (!c) { console.log(`NO ENCONTRADO: ${id}`); continue; }
    before.push(c);
    console.log(fmt(c, planFor(c)));
  }

  if (!APPLY) {
    console.log('\nDry run terminado. Nada se escribió.');
    return;
  }

  const backupPath = process.env.BACKUP_PATH;
  if (!backupPath) throw new Error('APPLY=1 requiere BACKUP_PATH');
  fs.writeFileSync(backupPath, JSON.stringify(before, null, 2));
  console.log(`\nBackup previo guardado en ${backupPath}`);

  await prisma.$transaction(async (tx) => {
    for (const c of before) {
      const p = planFor(c);
      await tx.contract.update({
        where: { id: c.id },
        data: { startMonth: p.newSm, currentMonth: p.updated.currentMonth, nextAdjustmentMonth: p.updated.nextAdjustmentMonth },
      });
      for (const h of p.historyChanges) {
        await tx.rentHistory.update({ where: { id: h.id }, data: { effectiveFromMonth: h.to } });
      }
      const res = await repairContractRecordMonthNumbers(p.updated, { deletePhantoms: false, client: tx });
      console.log(`${c.tenant?.name?.trim()}: historial ${p.historyChanges.length}, registros actualizados ${res.updated}, paidOrphans ${res.paidOrphans.length}`);
      if (res.paidOrphans.length) throw new Error(`paidOrphans en ${c.id}: ${JSON.stringify(res.paidOrphans)} — se revierte todo`);
    }
  }, { timeout: 300000, maxWait: 20000 }); // Neon tiene latencia: el default de 5 s no alcanza
  console.log('\nAPPLY terminado.');
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
