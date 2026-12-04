/*
 * Cómo se GUARDAN los pagos: después de CADA paso de cada escenario, ningún recibo puede haber
 * guardado servicios, alquiler, IVA o punitorios de más, y el mes, la Deuda y sus espejos tienen
 * que cuadrar (src/utils/auditPagos.js, códigos A1–A9).
 *
 * Escenarios armados sobre casos reales de la auditoría del 2026-12-04 (Tapia, Ciuro, Dávila,
 * Animal Groom) más todas las combinaciones de pagos parciales, deudas, saldo a favor, "Pagar
 * varios" y anulaciones.
 *
 * Run: bash test/integration/run.sh test/integration/pagosConceptos.test.js
 */
require('../../sim/clock.js');

const test = require('node:test');
const assert = require('node:assert');
const prisma = require('./prismaClient');
const { createGroup, createProperty, createTenant, cleanupGroup } = require('./fixtures');
const { flushRecalculation } = require('./flush');
const { getOrCreateMonthlyRecords } = require('../../src/services/monthlyRecordService');
const { addService, updateService, removeService } = require('../../src/services/monthlyServiceService');
const { closeMonth } = require('../../src/services/monthlyCloseService');
const { registerPayment, deleteTransaction } = require('../../src/services/paymentTransactionService');
const { payDebt, payDebtsBulk, cancelDebtPayment } = require('../../src/services/debtService');
const { auditPagos } = require('../../src/utils/auditPagos');

test.afterEach(() => global.__clearNow());
test.after(async () => { await prisma.$disconnect(); });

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

// ─── P1: lo ya cubierto sale de los recibos reales, no de re-repartir el efectivo ───────────

test('servicio cargado DESPUÉS del primer pago: el segundo pago lo cobra con su nombre (caso Tapia)', withSeed(
  { rent: 553495, services: [{ name: 'COCHERA', category: 'OTROS' }] },
  async (s) => {
    await openMonth(s, 3);
    await pay(s, 3, 553495, [2026, 3, 10]);
    await assertAudit(s.group.id, 'paga el alquiler');
    await svc(s, 3, 'COCHERA', 35000);
    const tx2 = await pay(s, 3, 35000, [2026, 3, 10]);
    assert.deepStrictEqual(conceptsOf(tx2), { COCHERA: 35000 });
    const t = await totals(s, 3);
    near(t.ALQUILER, 553495, 'alquiler total');
    near(t.COCHERA, 35000, 'cochera total');
    await assertAudit(s.group.id, 'paga la cochera');
  },
));

test('servicio cargado después de un pago con saldo a favor (caso Ciuro ago-2026)', withSeed(
  { rent: 708240, services: [{ name: 'EXPENSAS' }] },
  async (s) => {
    await openMonth(s, 3);
    await pay(s, 3, 708240 + 136760, [2026, 3, 5]); // marzo sobrepagado: queda $136.760 a favor
    await openMonth(s, 4);
    const abril = await recordOf(s, 4);
    near(abril.previousBalance, 136760, 'saldo a favor arrastrado');
    await pay(s, 4, 27310, [2026, 4, 8]); // con el crédito cubre $164.070 del alquiler
    await assertAudit(s.group.id, 'primer pago de abril');
    await svc(s, 4, 'EXPENSAS', 617830);
    const tx2 = await pay(s, 4, 1162000, [2026, 4, 8]);
    // Regla del motor: el saldo a favor es plata del primer pago y cubre servicios → alquiler.
    // Con las expensas ya cargadas, el crédito va a las expensas y el efectivo completa el resto.
    const c = conceptsOf(tx2);
    near(c.EXPENSAS, 617830 - 136760, 'expensas: lo que no cubrió el saldo a favor');
    near(c.ALQUILER, 708240 - 27310, 'alquiler: lo que no cubrió el primer pago');
    assert.strictEqual(c.SOBREPAGO, undefined);
    const t = await totals(s, 4);
    near(t.ALQUILER, 708240, 'el alquiler queda cubierto exacto, sin $27.310 de más');
    await assertAudit(s.group.id, 'segundo pago de abril');
  },
));

test('servicio que BAJA después de pagarlo: lo pagado de más cubre el alquiler, no se pierde', withSeed(
  { rent: 100000, services: [{ name: 'AGUA' }] },
  async (s) => {
    await openMonth(s, 3);
    const agua = await svc(s, 3, 'AGUA', 30000);
    await pay(s, 3, 50000, [2026, 3, 5]); // agua 30.000 + alquiler 20.000
    await updateService(agua.id, 10000); // el agua era 10.000: 20.000 ya pagados de más
    await flushRecalculation(prisma, s.group.id);
    const tx2 = await pay(s, 3, 60000, [2026, 3, 8]); // falta: 110.000 − 50.000 = 60.000
    const c = conceptsOf(tx2);
    near(c.ALQUILER, 60000, 'el 2º pago es todo alquiler');
    assert.strictEqual(c.AGUA, undefined);
    assert.strictEqual(c.SOBREPAGO, undefined);
    const rec = await recordOf(s, 3);
    assert.strictEqual(rec.status, 'COMPLETE');
  },
));

test('servicio BORRADO después de pagarlo: lo pagado cuenta para el resto', withSeed(
  { rent: 100000, services: [{ name: 'AGUA' }] },
  async (s) => {
    await openMonth(s, 3);
    const agua = await svc(s, 3, 'AGUA', 30000);
    await pay(s, 3, 40000, [2026, 3, 5]);
    await removeService(agua.id);
    await flushRecalculation(prisma, s.group.id);
    const tx2 = await pay(s, 3, 60000, [2026, 3, 8]);
    near(conceptsOf(tx2).ALQUILER, 60000, 'completa el alquiler');
    assert.strictEqual((await recordOf(s, 3)).status, 'COMPLETE');
  },
));

test('amountPaid desactualizado en el mes: el recibo sale de los recibos reales (caso Dávila jun-2026)', withSeed(
  { rent: 381317, services: [{ name: 'AGUA' }, { name: 'RENTA', category: 'IMPUESTO' }] },
  async (s) => {
    await openMonth(s, 3);
    await svc(s, 3, 'AGUA', 23725);
    await svc(s, 3, 'RENTA', 19610);
    const rec = await recordOf(s, 3);
    await prisma.monthlyRecord.update({ where: { id: rec.id }, data: { amountPaid: 426000 } }); // quedó viejo
    const tx = await pay(s, 3, 424652, [2026, 3, 9]);
    const c = conceptsOf(tx);
    near(c.ALQUILER, 381317, 'alquiler entero');
    near(c.AGUA, 23725, 'agua');
    near(c.RENTA, 19610, 'rentas');
    assert.strictEqual(c.SOBREPAGO, undefined);
    await assertAudit(s.group.id, 'pago con amountPaid viejo');
  },
));

// ─── Varios pagos en el mismo mes ─────────────────────────────────────────────────────────

test('5 pagos parciales en un mes (en gracia, tarde, mismo día): todo cuadra en cada paso', withSeed(
  { rent: 200000, services: [{ name: 'AGUA' }, { name: 'MUNICIPALIDAD', category: 'IMPUESTO' }] },
  async (s) => {
    await openMonth(s, 3);
    await svc(s, 3, 'AGUA', 15000);
    await svc(s, 3, 'MUNICIPALIDAD', 9000);
    const pagos = [
      [10000, [2026, 3, 5]], [50000, [2026, 3, 9]], [40000, [2026, 3, 15]],
      [30000, [2026, 3, 15]], [200000, [2026, 3, 22]],
    ];
    for (const [amt, date] of pagos) {
      await pay(s, 3, amt, date, date[2] === 15 ? 'EFECTIVO' : 'TRANSFERENCIA');
      await assertAudit(s.group.id, `pago de ${amt} el ${ymd(date)}`);
    }
    const t = await totals(s, 3);
    near(t.AGUA, 15000, 'agua');
    near(t.MUNICIPALIDAD, 9000, 'municipalidad');
    near(t.ALQUILER, 200000, 'alquiler');
    assert.ok(t.PUNITORIOS > 0, 'cobró mora');
  },
));

test('dos pagos el mismo día después de la gracia: la mora no se cobra dos veces (P2)', withSeed(
  { rent: 100000 },
  async (s) => {
    await openMonth(s, 3);
    await pay(s, 3, 50000, [2026, 3, 13]);
    await pay(s, 3, 30000, [2026, 3, 20]);
    await pay(s, 3, 10000, [2026, 3, 20]);
    await pay(s, 3, 40000, [2026, 3, 20]);
    await assertAudit(s.group.id, 'tres pagos el 20/3');
    const rec = await recordOf(s, 3);
    const punCobrada = (await totals(s, 3)).PUNITORIOS || 0;
    // Mora: 100.000 × 0,6% × 8 días (6 al 13) = 4.800 congelada; después 50.000 × 0,6% × 8 días
    // (13 al 20, ambos inclusive) = 2.400. Total 7.200, una sola vez.
    near(punCobrada, 7200, 'mora cobrada una sola vez', 1);
    assert.ok(rec.amountPaid >= 130000);
  },
));

// ─── Mes que pasa a Deuda ─────────────────────────────────────────────────────────────────

test('mes con IVA pagado en parte que pasa a Deuda: lo que falta es IVA, no alquiler (P3)', withSeed(
  { rent: 100000, pagaIva: true },
  async (s) => {
    await openMonth(s, 3);
    const rec = await recordOf(s, 3);
    if (!rec.includeIva) await prisma.monthlyRecord.update({ where: { id: rec.id }, data: { includeIva: true, ivaAmount: 21000 } });
    await flushRecalculation(prisma, s.group.id);
    await pay(s, 3, 100000, [2026, 3, 9]); // alquiler entero, falta el IVA
    await assertAudit(s.group.id, 'pago del alquiler');
    await close(s, 3);
    const debt = await debtOf(s, 3);
    near(debt.unpaidRentAmount, 0, 'la deuda no tiene alquiler impago');
    near(debt.unpaidServicesAmount, 21000, 'la deuda es el IVA');
    await openMonth(s, 4);
    setNow(2026, 4, 15);
    await payDebt(debt.id, 30000, '2026-04-15', 'TRANSFERENCIA');
    await assertAudit(s.group.id, 'paga la deuda');
    const t = await totals(s, 3);
    near(t.ALQUILER || 0, 100000, 'alquiler cobrado sólo una vez');
    assert.strictEqual(t.ALQUILER_DEUDA, undefined, 'nada de alquiler en el pago de la deuda');
  },
));

test('servicio cargado después de un pago parcial y mes cerrado a Deuda', withSeed(
  { rent: 100000, services: [{ name: 'AGUA' }] },
  async (s) => {
    await openMonth(s, 3);
    await pay(s, 3, 60000, [2026, 3, 9]);
    await svc(s, 3, 'AGUA', 20000);
    await assertAudit(s.group.id, 'agua cargada después del pago');
    await close(s, 3);
    const debt = await debtOf(s, 3);
    near(debt.unpaidRentAmount, 40000, 'alquiler impago');
    near(debt.unpaidServicesAmount, 20000, 'agua impaga');
    await openMonth(s, 4);
    setNow(2026, 4, 12);
    await payDebt(debt.id, 70000, '2026-04-12', 'TRANSFERENCIA');
    await assertAudit(s.group.id, 'pago de la deuda');
    const t = await totals(s, 3);
    near(t.ALQUILER + (t.ALQUILER_DEUDA || 0), 100000, 'alquiler total exacto');
    near(t.SERVICIOS_DEUDA, 20000, 'agua cobrada en la deuda');
  },
));

test('Deuda pagada en 3 partes, la última sólo mora: en cada paso cuadra', withSeed(
  { rent: 100000, services: [{ name: 'AGUA' }] },
  async (s) => {
    await openMonth(s, 3);
    await svc(s, 3, 'AGUA', 10000);
    await close(s, 3);
    const debt = await debtOf(s, 3);
    await openMonth(s, 4);
    for (const [amt, d] of [[30000, 6], [70000, 13]]) {
      setNow(2026, 4, d);
      await payDebt(debt.id, amt, ymd([2026, 4, d]), 'TRANSFERENCIA');
      await assertAudit(s.group.id, `pago de deuda ${amt} el ${d}/4`);
    }
    setNow(2026, 4, 20);
    const { calculateDebtPunitory } = require('../../src/services/debtService');
    const fresh = await prisma.debt.findUnique({ where: { id: debt.id } });
    const live = await calculateDebtPunitory(fresh, '2026-04-20', null, true);
    const owed = Math.round((live.remainingDebt + (live.unpaidAccumulatedPunitory || 0) + live.amount) * 100) / 100;
    await payDebt(debt.id, owed, '2026-04-20', 'TRANSFERENCIA');
    await assertAudit(s.group.id, 'salda la mora');
    assert.strictEqual((await prisma.debt.findUnique({ where: { id: debt.id } })).status, 'PAID');
    const t = await totals(s, 3);
    assert.strictEqual(t.SOBREPAGO, undefined, 'sin sobrepago: pagó lo justo');
  },
));

test('Deuda con saldo a favor del mes anterior, pagada en 2 partes (crédito y mora, P4)', withSeed(
  { rent: 100000 },
  async (s) => {
    await openMonth(s, 3);
    await pay(s, 3, 130000, [2026, 3, 5]); // 30.000 a favor para abril
    await openMonth(s, 4);
    await close(s, 4); // abril sin pagos: Deuda con 30.000 de crédito aplicado
    const debt = await debtOf(s, 4);
    near(debt.appliedCredit, 30000, 'crédito aplicado a la deuda');
    await openMonth(s, 5);
    setNow(2026, 5, 8);
    await payDebt(debt.id, 50000, '2026-05-08', 'TRANSFERENCIA');
    await assertAudit(s.group.id, 'primer pago de la deuda con crédito');
    setNow(2026, 5, 18);
    const { calculateDebtPunitory } = require('../../src/services/debtService');
    const fresh = await prisma.debt.findUnique({ where: { id: debt.id } });
    const live = await calculateDebtPunitory(fresh, '2026-05-18', null, true);
    const owed = Math.round((live.remainingDebt + (live.unpaidAccumulatedPunitory || 0) + live.amount) * 100) / 100;
    await payDebt(debt.id, owed, '2026-05-18', 'TRANSFERENCIA');
    await assertAudit(s.group.id, 'salda la deuda');
    const after = await prisma.debt.findUnique({ where: { id: debt.id } });
    assert.strictEqual(after.status, 'PAID');
    const t = await totals(s, 4);
    assert.ok(!t.SOBREPAGO || t.SOBREPAGO < 1, `sin sobrepago fantasma (SOBREPAGO=${t.SOBREPAGO})`);
  },
));

test('pago de deuda con fecha ANTERIOR a otro ya cargado: se rechaza (P5)', withSeed(
  { rent: 100000 },
  async (s) => {
    await openMonth(s, 3);
    await close(s, 3);
    const debt = await debtOf(s, 3);
    await openMonth(s, 4);
    setNow(2026, 4, 20);
    await payDebt(debt.id, 40000, '2026-04-20', 'TRANSFERENCIA');
    await assert.rejects(() => payDebt(debt.id, 20000, '2026-04-10', 'TRANSFERENCIA'), /anterior|orden/i);
    await assertAudit(s.group.id, 'rechazo del pago con fecha anterior');
  },
));

test('"Pagar varios": marzo + abril + parte de mayo en un solo pago', withSeed(
  { rent: 100000, services: [{ name: 'AGUA' }] },
  async (s) => {
    for (const m of [3, 4]) {
      await openMonth(s, m);
      await svc(s, m, 'AGUA', 8000);
      await close(s, m);
    }
    await openMonth(s, 5);
    await svc(s, 5, 'AGUA', 8000);
    setNow(2026, 5, 12);
    const d3 = await debtOf(s, 3);
    const d4 = await debtOf(s, 4);
    const mayo = await recordOf(s, 5);
    await payDebtsBulk(s.group.id, [d3.id, d4.id], 300000, '2026-05-12', 'EFECTIVO', null, mayo.id);
    await assertAudit(s.group.id, 'pago múltiple');
    assert.strictEqual((await prisma.debt.findUnique({ where: { id: d3.id } })).status, 'PAID');
    assert.strictEqual((await prisma.debt.findUnique({ where: { id: d4.id } })).status, 'PAID');
    const t5 = await totals(s, 5);
    assert.ok((t5.AGUA || 0) > 0, 'el sobrante fue al mes actual, servicios primero');
  },
));

// ─── Saldo a favor y anulaciones ──────────────────────────────────────────────────────────

test('sobrepago → saldo a favor → se aplica en el mes siguiente (cubre de más y se arrastra)', withSeed(
  { rent: 100000, services: [{ name: 'AGUA' }] },
  async (s) => {
    await openMonth(s, 3);
    await svc(s, 3, 'AGUA', 5000);
    await pay(s, 3, 300000, [2026, 3, 5]); // 195.000 a favor
    await assertAudit(s.group.id, 'sobrepago');
    await openMonth(s, 4);
    await svc(s, 4, 'AGUA', 5000);
    const abril = await recordOf(s, 4);
    assert.strictEqual(abril.status, 'COMPLETE', 'abril cubierto por el crédito');
    await openMonth(s, 5);
    near((await recordOf(s, 5)).previousBalance, 90000, 'mayo hereda lo que sobró');
    await svc(s, 5, 'AGUA', 5000);
    await pay(s, 5, 15000, [2026, 5, 7]);
    await assertAudit(s.group.id, 'mayo con crédito + efectivo');
    assert.strictEqual((await recordOf(s, 5)).status, 'COMPLETE');
  },
));

test('anular pagos del mes y de deuda (LIFO): cada paso cuadra y vuelve a cero', withSeed(
  { rent: 100000, services: [{ name: 'AGUA' }] },
  async (s) => {
    await openMonth(s, 3);
    await svc(s, 3, 'AGUA', 10000);
    const t1 = await pay(s, 3, 40000, [2026, 3, 8]);
    const t2 = await pay(s, 3, 20000, [2026, 3, 9]);
    await close(s, 3);
    const debt = await debtOf(s, 3);
    await openMonth(s, 4);
    setNow(2026, 4, 10);
    await payDebt(debt.id, 25000, '2026-04-10', 'TRANSFERENCIA');
    setNow(2026, 4, 15);
    await payDebt(debt.id, 15000, '2026-04-15', 'TRANSFERENCIA');
    await assertAudit(s.group.id, 'dos pagos de deuda');
    const pays = await prisma.debtPayment.findMany({ where: { debtId: debt.id }, orderBy: { createdAt: 'asc' } });
    await cancelDebtPayment(debt.id, pays[1].id);
    await assertAudit(s.group.id, 'anula el último pago de deuda');
    const mirror = (await recordOf(s, 3)).transactions.filter((t) => new Date(t.createdAt) >= new Date(debt.createdAt));
    await deleteTransaction(s.group.id, mirror[mirror.length - 1].id);
    await assertAudit(s.group.id, 'anula el otro pago de deuda desde Pagos');
    const d = await prisma.debt.findUnique({ where: { id: debt.id } });
    near(d.amountPaid, 0, 'la deuda vuelve a no tener pagos');
    assert.ok(t1 && t2);
  },
));
