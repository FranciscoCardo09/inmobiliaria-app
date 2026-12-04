/*
 * Helpers de escenarios de pagos para los tests de integración (pagosConceptos, liquidacionPorFecha).
 * Usan el flujo REAL (getOrCreateMonthlyRecords, addService, registerPayment, closeMonth, payDebt)
 * con el reloj simulado de sim/clock.js.
 */
require('../../sim/clock.js');

const assert = require('node:assert');
const prisma = require('./prismaClient');
const { createGroup, createProperty, createTenant, cleanupGroup } = require('./fixtures');
const { flushRecalculation } = require('./flush');
const { getOrCreateMonthlyRecords } = require('../../src/services/monthlyRecordService');
const { addService } = require('../../src/services/monthlyServiceService');
const { closeMonth } = require('../../src/services/monthlyCloseService');
const { registerPayment } = require('../../src/services/paymentTransactionService');
const { auditPagos } = require('../../src/utils/auditPagos');


const near = (a, b, msg, tol = 0.02) => assert.ok(Math.abs((a || 0) - (b || 0)) <= tol, `${msg}: ${a} vs ${b}`);
const ymd = ([y, m, d]) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

/** Corre la auditoría sobre el grupo y falla mostrando cada hallazgo. */
async function assertAudit(groupId, step) {
  await flushRecalculation(prisma, groupId);
  const res = await auditPagos(prisma, { groupId });
  const lines = res.flatMap((r) => r.issues.map((i) => `${r.periodo} [${i.code}] ${i.msg}`));
  assert.deepStrictEqual(lines, [], `auditoría después de "${step}":\n  ${lines.join('\n  ')}`);
}

/** Contrato de prueba. services: [{ name, category, amount }]. */
async function seed({ rent = 100000, pagaIva = false, services = [], startMonth = 3, terms = {} } = {}) {
  const group = await createGroup(prisma);
  const property = await createProperty(prisma, group.id);
  const tenant = await createTenant(prisma, group.id);
  const contract = await prisma.contract.create({
    data: {
      groupId: group.id, propertyId: property.id, tenantId: tenant.id, contractType: 'INQUILINO',
      startDate: new Date(2026, startMonth - 1, 1, 12), startMonth: 1, durationMonths: 24, baseRent: rent,
      pagaIva, punitoryStartDay: 6, punitoryGraceDay: 10, punitoryPercent: 0.006, ...terms,
    },
  });
  await prisma.rentHistory.create({ data: { contractId: contract.id, effectiveFromMonth: 1, rentAmount: rent, reason: 'INICIAL' } });
  const types = {};
  for (const s of services) {
    if (!types[s.name]) {
      types[s.name] = await prisma.conceptType.create({
        data: { groupId: group.id, name: s.name, label: s.name, category: s.category || 'SERVICIO' },
      });
    }
  }
  return { group, contract, types };
}

const setNow = (y, m, d) => global.__setNow(y, m, d);
const recordOf = (s, m) => prisma.monthlyRecord.findFirst({
  where: { contractId: s.contract.id, periodMonth: m, periodYear: 2026 },
  include: { transactions: { include: { concepts: true }, orderBy: { createdAt: 'asc' } }, services: true },
});
const debtOf = (s, m) => prisma.debt.findFirst({ where: { contractId: s.contract.id, periodMonth: m, periodYear: 2026 } });

async function openMonth(s, m) {
  setNow(2026, m, 1);
  await getOrCreateMonthlyRecords(s.group.id, m, 2026);
  await flushRecalculation(prisma, s.group.id);
  return recordOf(s, m);
}
async function svc(s, m, name, amount) {
  const rec = await recordOf(s, m);
  const created = await addService(rec.id, s.types[name].id, amount);
  await flushRecalculation(prisma, s.group.id);
  return created;
}
async function pay(s, m, amount, date, method = 'TRANSFERENCIA') {
  setNow(...date);
  const rec = await recordOf(s, m);
  const res = await registerPayment(s.group.id, rec.id, { paymentDate: ymd(date), amount, paymentMethod: method });
  await flushRecalculation(prisma, s.group.id);
  return res.transaction;
}
async function close(s, m) {
  setNow(2026, m + 1, 1);
  await closeMonth(s.group.id, m, 2026);
  await flushRecalculation(prisma, s.group.id);
}
const conceptsOf = (tx) => Object.fromEntries((tx.concepts || []).map((c) => [c.type, c.amount]));
/** Suma, sobre todos los recibos del mes, cada tipo de concepto. */
async function totals(s, m) {
  const rec = await recordOf(s, m);
  const t = {};
  for (const tx of rec.transactions) for (const c of tx.concepts) t[c.type] = Math.round(((t[c.type] || 0) + c.amount) * 100) / 100;
  return t;
}
const withSeed = (opts, fn) => async () => {
  const s = await seed(opts);
  try { await fn(s); } finally { await cleanupGroup(prisma, s.group.id); }
};

module.exports = {
  prisma, near, ymd, assertAudit, seed, setNow, recordOf, debtOf, openMonth, svc, pay, close,
  conceptsOf, totals, withSeed, cleanupGroup,
};
