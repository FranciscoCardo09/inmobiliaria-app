// Reparación de datos: MonthlyRecord.monthNumber rancio en todos los contratos.
//
// Causa: monthNumber se fija al crear el registro y sólo se corrige al editar un
// contrato con cambio de cronograma. Cuando el cronograma cambia por otra vía
// (p. ej. updateContract con currentMonth congelado, o renovaciones), quedan
// registros cuyo "Mes N" no coincide con startDate/startMonth actuales. La UI
// usa la fórmula viva; recibos y Liquidación usaban el número guardado.
// (Ahora recibos/Liquidación ya muestran la fórmula viva, ver utils/contractMonth.js;
// este script deja además el dato guardado consistente.)
//
// DRY RUN por defecto. Con APPLY=1 aplica repairContractRecordMonthNumbers por contrato
// con deletePhantoms:false: NUNCA borra registros; los que tienen plata fuera de rango
// se reportan (paidOrphans) y no se tocan.
//
// Ejecutar con TZ=UTC (producción corre en UTC; ver memoria produccion-corre-en-utc).
//   TZ=UTC node scripts/repair-month-numbers-stale.js            # dry run
//   TZ=UTC APPLY=1 node scripts/repair-month-numbers-stale.js    # aplica

const APPLY = process.env.APPLY === '1';
const prisma = require('../src/lib/prisma');
const { getMonthNumber } = require('../src/utils/contractMonth');
const { repairContractRecordMonthNumbers } = require('../src/services/monthlyRecordService');

async function main() {
  console.log(APPLY ? '*** MODO APPLY ***' : '*** DRY RUN (sin cambios) ***');

  const contracts = await prisma.contract.findMany({
    select: {
      id: true, startDate: true, startMonth: true, durationMonths: true,
      active: true, renewedAt: true, rescindedAt: true,
      monthlyRecords: { select: { id: true, periodMonth: true, periodYear: true, monthNumber: true } },
    },
  });

  let affectedContracts = 0;
  let affectedRecords = 0;
  for (const c of contracts) {
    const endMonth = c.startMonth + c.durationMonths - 1;
    const mismatched = c.monthlyRecords.filter((r) => {
      const target = getMonthNumber(c, r.periodMonth, r.periodYear);
      const inOrPost = target >= c.startMonth && target <= endMonth + 1;
      return inOrPost && r.monthNumber !== target;
    });
    if (mismatched.length === 0) continue;
    affectedContracts++;
    affectedRecords += mismatched.length;
    console.log(`contrato ${c.id} startDate=${c.startDate.toISOString().slice(0, 10)} startMonth=${c.startMonth} renewedAt=${c.renewedAt ? 'sí' : 'no'}: ${mismatched.length} registros`);
    if (APPLY) {
      const res = await repairContractRecordMonthNumbers(c, { deletePhantoms: false });
      console.log(`   -> actualizados=${res.updated} paidOrphans=${res.paidOrphans.length}`);
      if (res.paidOrphans.length) console.log('   paidOrphans:', JSON.stringify(res.paidOrphans));
    }
  }

  console.log(`\nResumen: ${affectedContracts} contratos, ${affectedRecords} registros ${APPLY ? 'corregidos' : 'a corregir (dry run)'}.`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
