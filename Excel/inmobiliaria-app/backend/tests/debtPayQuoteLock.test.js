'use strict';

/**
 * Caso real: Molina Maria Claudia, Septiembre 2026 (deuda 247e2e5b…, Neon, 2026-12-10).
 *
 * Alquiler+servicios impagos $1.119.451 + mora al 9/10 (39 días) $246.286,17 = $1.365.737,17.
 * Pago 1 (transferencia) $765.757. Pago 2 (efectivo): la cotización era $599.980,17, pero se
 * cargó $600.000 → $19,83 de "saldo a favor" fantasma que pasó a octubre.
 *
 * Fix: `payDebt` acepta `expectedTotal` (la cotización que vio el operador). Si no coincide
 * con el total real al momento de cobrar (tolerancia $1), rechaza con QUOTE_CHANGED y no
 * escribe nada. Sin `expectedTotal` el comportamiento queda igual (bulk, scripts, Postman).
 *
 * Run with: cd inmobiliaria-app/backend && npm test
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const proxyquire = require('proxyquire').noCallThru();
const { makeFakePrisma } = require('./helpers/fakePrisma');

const GROUP = 'g1';
const CONTRACT = 'c1';
const DEBT = 'd1';

// Motor de punitorios stubeado con los números reales del caso: 39 días la primera vez
// (desde el inicio de la mora), 0 días cuando ya hubo un pago el mismo día.
function buildDebtService(prisma) {
  return proxyquire('../src/services/debtService', {
    '../lib/prisma': prisma,
    '../utils/punitory': {
      calculatePunitoryV2: (paymentDate, pm, py, base, sd, gd, pct, holidays, lastPaymentDate) => {
        if (!lastPaymentDate) return { amount: 246286.17, days: 39 };
        return { amount: 0, days: 0 };
      },
      getHolidaysForYear: async () => [],
      round2: (n) => Math.round(n * 100) / 100,
    },
    './monthlyRecordService': {
      recalculateMonthlyRecord: async () => ({ status: 'COMPLETE' }),
      recalculateMultipleRecords: async () => 0,
    },
  });
}

async function seed(prisma) {
  await prisma.contract.create({
    data: {
      id: CONTRACT, groupId: GROUP, renewedFromContractId: null,
      startDate: new Date(2026, 1, 1), startMonth: 1, durationMonths: 24, rescindedAt: null,
      punitoryStartDay: 6, punitoryGraceDay: 10, punitoryPercent: 0.006,
    },
  });
  await prisma.debt.create({
    data: {
      id: DEBT, groupId: GROUP, contractId: CONTRACT, monthlyRecordId: null,
      periodMonth: 9, periodYear: 2026, periodLabel: 'Septiembre 2026',
      unpaidRentAmount: 1052505, unpaidServicesAmount: 66946, appliedCredit: 0,
      accumulatedPunitory: 0, amountPaid: 0, previousRecordPayment: 0,
      currentTotal: 1365737.17, status: 'OPEN',
      punitoryPercent: 0.006, punitoryStartDate: new Date(2026, 8, 1),
    },
  });
}

describe('payDebt — cotización bloqueada (expectedTotal) — caso Molina sep-2026', () => {
  test('el 1er pago (transferencia 765.757) se acepta sin expectedTotal, como hoy', async () => {
    const prisma = makeFakePrisma();
    const svc = buildDebtService(prisma);
    await seed(prisma);

    await svc.payDebt(DEBT, 765757, '2026-10-09', 'TRANSFERENCIA', null);

    const debt = await prisma.debt.findUnique({ where: { id: DEBT } });
    assert.strictEqual(debt.amountPaid, 765757);
    assert.strictEqual(debt.status, 'PARTIAL');
  });

  test('cotización VIEJA (vista antes del 1er pago): rechaza con QUOTE_CHANGED y no escribe nada', async () => {
    const prisma = makeFakePrisma();
    const svc = buildDebtService(prisma);
    await seed(prisma);
    await svc.payDebt(DEBT, 765757, '2026-10-09', 'TRANSFERENCIA', null);

    // El operador tenía la pantalla de antes del pago 1: $1.365.737,17. Ahora el total es $599.980,17.
    await assert.rejects(
      () => svc.payDebt(DEBT, 600000, '2026-10-09', 'EFECTIVO', null, false, 1365737.17),
      (err) => err.code === 'QUOTE_CHANGED' && err.currentTotal === 599980.17,
    );

    const debt = await prisma.debt.findUnique({ where: { id: DEBT } });
    assert.strictEqual(debt.amountPaid, 765757, 'no debe moverse el pagado');
    const payments = await prisma.debtPayment.findMany({ where: { debtId: DEBT } });
    assert.strictEqual(payments.length, 1, 'no debe crearse el DebtPayment rechazado');
  });

  test('cotización vigente (599.980,17): acepta el pago y la deuda cierra sin SOBREPAGO', async () => {
    const prisma = makeFakePrisma();
    const svc = buildDebtService(prisma);
    await seed(prisma);
    await svc.payDebt(DEBT, 765757, '2026-10-09', 'TRANSFERENCIA', null);

    await svc.payDebt(DEBT, 599980.17, '2026-10-09', 'EFECTIVO', null, false, 599980.17);

    const debt = await prisma.debt.findUnique({ where: { id: DEBT } });
    assert.strictEqual(debt.status, 'PAID');
    assert.strictEqual(debt.amountPaid, 1365737.17);

    const txs = await prisma.paymentTransaction.findMany({ where: {} });
    assert.ok(txs.length >= 2, 'se registraron los dos pagos');
    const concepts = await prisma.transactionConcept.findMany({ where: { type: 'SOBREPAGO' } });
    assert.strictEqual(concepts.length, 0, 'ningún centavo de más debe quedar como saldo a favor');
  });

  test('diferencia de $0,50 con la cotización (redondeo del modal) no bloquea', async () => {
    const prisma = makeFakePrisma();
    const svc = buildDebtService(prisma);
    await seed(prisma);
    await svc.payDebt(DEBT, 765757, '2026-10-09', 'TRANSFERENCIA', null);

    await assert.doesNotReject(
      () => svc.payDebt(DEBT, 599980.17, '2026-10-09', 'EFECTIVO', null, false, 599980.67),
    );
  });

  test('sin expectedTotal (bulk, scripts, Postman) el comportamiento no cambia', async () => {
    const prisma = makeFakePrisma();
    const svc = buildDebtService(prisma);
    await seed(prisma);
    await svc.payDebt(DEBT, 765757, '2026-10-09', 'TRANSFERENCIA', null);

    await assert.doesNotReject(() => svc.payDebt(DEBT, 600000, '2026-10-09', 'EFECTIVO', null));
  });
});
