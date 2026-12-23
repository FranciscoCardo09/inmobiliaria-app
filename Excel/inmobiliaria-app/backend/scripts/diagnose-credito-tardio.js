/**
 * SOLO LECTURA. Impacto del arreglo del saldo a favor tardío (caso Airaldi, 2026-12-23):
 *  (a) meses sin pagos desde dic-2026 cuya mora cambia por la regla del crédito PARCIAL;
 *  (b) primeros cobros de esos meses guardados como SOBREPAGO cuando pagaban mora.
 * No lee las columnas nuevas: sirve sobre una base que todavía no las tiene.
 *
 * Uso: DATABASE_URL=<copia> TZ=UTC node scripts/diagnose-credito-tardio.js [AAAA-MM-DD]
 */
const prisma = require('../src/lib/prisma');
const { computeLiveRecordPunitory, getHolidaysForYear, round2, CREDITO_TARDIO_DESDE } = require('../src/utils/punitory');
const { previousRecordCreditDate } = require('../src/services/creditDate');
const { getTodayLocalString } = require('../src/utils/dateUtils');

const pesos = (n) => `$${round2(n).toLocaleString('es-AR')}`;
const TX = { select: { paymentDate: true, createdAt: true, amount: true, concepts: { select: { type: true, amount: true } } }, orderBy: [{ paymentDate: 'asc' }, { createdAt: 'asc' }] };

(async () => {
  const hoy = process.argv[2] || getTodayLocalString();
  await prisma.$transaction(async (db) => {
    await db.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    const records = await db.monthlyRecord.findMany({
      where: { periodYear: { gte: Math.floor((CREDITO_TARDIO_DESDE - 1) / 12) }, previousBalance: { gt: 0 }, debt: { is: null } },
      select: {
        id: true, contractId: true, monthNumber: true, periodMonth: true, periodYear: true, rentAmount: true, servicesTotal: true,
        includeIva: true, previousBalance: true, isPostExpiry: true, balanceForgiven: true, balanceForgivenAt: true,
        group: { select: { name: true } }, transactions: TX,
        contract: { select: { punitoryStartDay: true, punitoryGraceDay: true, punitoryPercent: true, tenant: { select: { name: true } } } },
      },
    });
    const cambia = []; const mal = [];
    for (const r of records) {
      if (r.periodYear * 12 + r.periodMonth < CREDITO_TARDIO_DESDE) continue;
      const creditDate = await previousRecordCreditDate(r, db);
      const holidays = await getHolidaysForYear(r.periodYear);
      const first = r.transactions[0];
      const base = { ...r, transactions: [], amountPaid: 0, punitoryAmount: 0 };
      const calc = (extra, date) => computeLiveRecordPunitory({ ...base, ...extra }, r.contract, holidays, { isFullyPaid: false, calculationDate: date });
      const quien = `${r.group.name} | ${r.contract.tenant?.name || '-'} | ${r.periodMonth}/${r.periodYear}`;
      const cargos = r.rentAmount + r.servicesTotal + (r.includeIva ? r.rentAmount * 0.21 : 0);
      if (!first) {
        const despues = calc({ creditDate }, hoy);
        const antes = r.previousBalance >= cargos - 1 ? despues : calc({}, hoy);
        if (Math.abs(despues.amount - antes.amount) > 1) cambia.push(`${quien}: saldo a favor ${pesos(r.previousBalance)}; mora ${pesos(antes.amount)} -> ${pesos(despues.amount)}`);
      } else {
        const dia = first.paymentDate.toISOString().slice(0, 10);
        const debia = calc({ creditDate }, dia);
        const sobre = first.concepts.filter((c) => c.type === 'SOBREPAGO').reduce((s, c) => s + c.amount, 0);
        if (debia.creditoTardio && debia.amount > 1 && sobre > 1) mal.push(`${quien}: pagó ${pesos(first.amount)} el ${dia}; sobrepago ${pesos(sobre)}, mora que debía ${pesos(debia.amount)}`);
      }
    }
    console.log(`Al ${hoy}: ${records.length} meses con saldo a favor y sin deuda.`);
    console.log(`\n(a) Mora que cambia: ${cambia.length}`); cambia.forEach((l) => console.log('  ' + l));
    console.log(`\n(b) Cobros guardados como sobrepago: ${mal.length}`); mal.forEach((l) => console.log('  ' + l));
  }, { timeout: 60000 });
  await prisma.$disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
