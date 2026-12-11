'use strict';

/**
 * "Mes N" de contrato en TODAS las partes (recibo global, recibo por cobro,
 * número de recibo, historial del estado de cuentas), para TODOS los meses y
 * contratos (nuevos, renovados, con mes extra post-vencimiento).
 *
 * Caso base (Micaela Cadaillon): la UI calcula el mes en vivo con startDate +
 * startMonth; los papeles leían el monthNumber guardado, que puede estar rancio.
 * Acá el monthNumber guardado se siembra SIEMPRE distinto al correcto, así un
 * regreso al código viejo rompe el test.
 *
 * Run: cd inmobiliaria-app/backend && node --test tests/mesContratoEnPartes.test.js
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const proxyquire = require('proxyquire').noCallThru();
const { makeFakePrisma } = require('./helpers/fakePrisma');
const { calculateCurrentContractMonth, parseLocalDate } = require('../src/utils/dateUtils');
const { getMonthNumber, contractMonthOfRecord } = require('../src/utils/contractMonth');
const { MONTH_NAMES } = require('../src/utils/constants');

const GROUP = 'g1';

// ---------------------------------------------------------------------------
// Configuraciones de contrato: nuevos, renovados (startMonth 1 como renewContract),
// distinto día de inicio, duración corta/larga.
// ---------------------------------------------------------------------------
const CONFIGS = [
  { name: 'nuevo 24m inicio 1-ene-2026', startDate: '2026-01-01', startMonth: 1, durationMonths: 24 },
  { name: 'nuevo 36m inicio 15-mar-2026', startDate: '2026-03-15', startMonth: 1, durationMonths: 36 },
  { name: 'renovado 24m inicio 15-nov-2026', startDate: '2026-11-15', startMonth: 1, durationMonths: 24 },
  { name: 'renovado 12m inicio 1-dic-2026', startDate: '2026-12-01', startMonth: 1, durationMonths: 12 },
  { name: 'renovado 24m inicio 31-may-2027', startDate: '2027-05-31', startMonth: 1, durationMonths: 24 },
  { name: 'startMonth 5 (cronograma desplazado)', startDate: '2026-02-10', startMonth: 5, durationMonths: 12 },
];

// Recorre el contrato entero + el mes extra post-vencimiento.
function periodsOf(config) {
  const start = parseLocalDate(config.startDate);
  const out = [];
  const total = config.durationMonths + 1; // +1: mes extra post-vencimiento
  for (let i = 0; i < total; i++) {
    const d = new Date(start.getFullYear(), start.getMonth() + i, 1);
    out.push({ periodMonth: d.getMonth() + 1, periodYear: d.getFullYear(), expected: config.startMonth + i });
  }
  return out;
}

// Monthnumber guardado DELIBERADAMENTE incorrecto (rancio) para que el test
// distinga el valor calculado del valor guardado.
const stale = (expected) => (expected % 40) + 7;

function contractRow(config, overrides = {}) {
  return {
    id: 'c1', groupId: GROUP, contractType: 'INQUILINO', active: true,
    startDate: parseLocalDate(config.startDate), startMonth: config.startMonth,
    durationMonths: config.durationMonths, rescindedAt: null, renewedAt: null,
    tenant: { id: 't1', name: 'Micaela Cadaillon', dni: '30111222' },
    contractTenants: [],
    property: { id: 'p1', address: 'Calle Falsa 123', owner: { id: 'o1', name: 'Propietario SA', dni: '20111222', phone: null } },
    ...overrides,
  };
}

function buildReports(prisma) {
  return proxyquire('../src/services/reportDataService', { '../lib/prisma': prisma });
}

async function seedGroup(prisma) {
  await prisma.group.create({ data: { id: GROUP, name: 'Test SRL', currency: 'ARS' } });
}

// ---------------------------------------------------------------------------
// 1. Fórmula: la misma que la UI, para cada mes de cada configuración.
// ---------------------------------------------------------------------------
describe('fórmula única == cálculo de la UI, todos los meses', () => {
  for (const cfg of CONFIGS) {
    test(`${cfg.name}`, () => {
      const start = parseLocalDate(cfg.startDate);
      for (const p of periodsOf(cfg)) {
        const rec = { periodMonth: p.periodMonth, periodYear: p.periodYear, monthNumber: stale(p.expected), contract: contractRow(cfg) };
        const got = contractMonthOfRecord(rec);
        assert.equal(got, p.expected, `${p.periodMonth}/${p.periodYear}`);
        // La UI (calculateCurrentContractMonth) tope en durationMonths: se compara
        // sólo mientras el mes de contrato cae dentro de la duración. (Con startMonth>1
        // la UI corta en durationMonths y no en endMonth: hallazgo aparte, ver nota.)
        if (p.expected <= cfg.durationMonths) {
          const mid = new Date(p.periodYear, p.periodMonth - 1, 15, 12);
          const ui = calculateCurrentContractMonth(start, cfg.startMonth, cfg.durationMonths, mid);
          assert.equal(got, ui, `UI vs papel en ${p.periodMonth}/${p.periodYear}`);
        }
        assert.equal(getMonthNumber(contractRow(cfg), p.periodMonth, p.periodYear), p.expected);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// 2. Recibo global (getPagoEfectivoFromRecord): concepto "Alquiler <mes> (Mes N)".
// ---------------------------------------------------------------------------
describe('recibo global: concepto de alquiler muestra el mes correcto', () => {
  for (const cfg of CONFIGS) {
    test(`${cfg.name}`, async () => {
      const prisma = makeFakePrisma();
      await seedGroup(prisma);
      const svc = buildReports(prisma);
      for (const p of periodsOf(cfg)) {
        const id = `mr-${p.periodYear}-${p.periodMonth}`;
        await prisma.monthlyRecord.create({
          data: {
            id, groupId: GROUP, contractId: 'c1',
            periodMonth: p.periodMonth, periodYear: p.periodYear, monthNumber: stale(p.expected),
            rentAmount: 100000, servicesTotal: 0, includeIva: false, previousBalance: 0,
            punitoryDays: 0, punitoryForgiven: false,
            contract: contractRow(cfg), services: [], transactions: [], debt: null,
          },
        });
        const data = await svc.getPagoEfectivoFromRecord(GROUP, id, null);
        const mes = MONTH_NAMES[p.periodMonth];
        const alquiler = data.conceptos.find((c) => c.concepto.startsWith('Alquiler'));
        assert.ok(alquiler, `renglón de alquiler en ${mes} ${p.periodYear}`);
        assert.equal(alquiler.concepto, `Alquiler ${mes} (Mes ${p.expected})`, `${mes} ${p.periodYear}`);
        assert.ok(data.receiptNumber.endsWith(`-${p.expected}`), `número de recibo ${data.receiptNumber}`);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// 3. Recibo por cobro (transactionId): número de recibo generado con el mes correcto.
// ---------------------------------------------------------------------------
describe('recibo por cobro: número de recibo con el mes correcto', () => {
  for (const cfg of CONFIGS) {
    test(`${cfg.name}`, async () => {
      const prisma = makeFakePrisma();
      await seedGroup(prisma);
      const svc = buildReports(prisma);
      for (const p of periodsOf(cfg)) {
        const id = `mr-${p.periodYear}-${p.periodMonth}`;
        const txId = `tx-${p.periodYear}-${p.periodMonth}`;
        await prisma.monthlyRecord.create({
          data: {
            id, groupId: GROUP, contractId: 'c1',
            periodMonth: p.periodMonth, periodYear: p.periodYear, monthNumber: stale(p.expected),
            rentAmount: 100000, servicesTotal: 0, includeIva: false, previousBalance: 0,
            punitoryDays: 0, punitoryForgiven: false, amountPaid: 100000,
            contract: contractRow(cfg), services: [], debt: null,
            transactions: [{
              id: txId, amount: 100000, paymentDate: new Date(p.periodYear, p.periodMonth - 1, 10, 12),
              paymentMethod: 'EFECTIVO', receiptNumber: null, monthlyRecordId: id,
              concepts: [{ type: 'ALQUILER', amount: 100000, description: 'Alquiler' }],
            }],
          },
        });
        const data = await svc.getPagoEfectivoFromRecord(GROUP, id, txId);
        const pm = String(p.periodMonth).padStart(2, '0');
        assert.equal(data.receiptNumber, `REC-${p.periodYear}${pm}-${p.expected}-P1`, `${p.periodMonth}/${p.periodYear}`);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// 4. Historial del estado de cuentas: mesContrato de cada fila.
// ---------------------------------------------------------------------------
describe('historial del estado de cuentas: mesContrato de cada fila', () => {
  for (const cfg of CONFIGS) {
    test(`${cfg.name}`, async () => {
      const prisma = makeFakePrisma();
      await seedGroup(prisma);
      const svc = buildReports(prisma);
      const contract = contractRow(cfg);
      const periods = periodsOf(cfg);
      await prisma.contract.create({ data: { ...contract, id: 'c1', groupId: GROUP } });
      for (const p of periods) {
        await prisma.monthlyRecord.create({
          data: {
            id: `mr-${p.periodYear}-${p.periodMonth}`, groupId: GROUP, contractId: 'c1',
            periodMonth: p.periodMonth, periodYear: p.periodYear, monthNumber: stale(p.expected),
            rentAmount: 100000, servicesTotal: 0, punitoryAmount: 0, totalDue: 100000,
            amountPaid: 0, balance: 0, status: 'PENDING', isPaid: false,
            contract, services: [], transactions: [], debt: null,
          },
        });
      }
      const data = await svc.getEstadoCuentasData(GROUP, 'c1');
      assert.ok(data, 'estado de cuentas generado');
      assert.equal(data.historial.length, periods.length, 'una fila por mes');
      data.historial.forEach((row, i) => {
        assert.equal(row.mesContrato, periods[i].expected, `fila ${row.periodo}`);
      });
    });
  }
});
