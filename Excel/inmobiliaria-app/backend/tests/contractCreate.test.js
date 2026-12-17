'use strict';

/**
 * Alta de contratos (createContract), con y sin índice de ajuste.
 *
 * Bug (caso Mariana Lopez, Los Pinos 3989 Torre 1 - 2 B, dic-2026): el commit
 * 8e25cea movió el cálculo de `elapsedMonths` a deriveStartMonth y borró la
 * variable, pero createContract la seguía usando en la rama del índice de
 * ajuste. Todo contrato nuevo CON índice terminaba en ReferenceError → 500
 * "Error interno del servidor". Sin índice se creaba bien, y ningún test
 * ejecutaba esa rama.
 *
 * Run: cd inmobiliaria-app/backend && node --test tests/contractCreate.test.js
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const proxyquire = require('proxyquire').noCallThru();
const { makeFakePrisma } = require('./helpers/fakePrisma');

// Primer día del mes a `n` meses de hoy (negativo = pasado), como lo manda el form.
function monthStart(n) {
  const now = new Date();
  const d = new Date(Date.UTC(now.getFullYear(), now.getMonth() + n, 1, 12));
  return d.toISOString().slice(0, 10);
}

async function buildEnv() {
  const prisma = makeFakePrisma();
  // Prisma real, con `include`, devuelve [] si no hay inquilinos; el fake no resuelve includes.
  const createRow = prisma.contract.create;
  prisma.contract.create = async (args) => {
    const row = await createRow(args);
    return { ...row, contractTenants: row.contractTenants || [] };
  };
  const adjustmentService = proxyquire('../src/services/adjustmentService', { '../lib/prisma': prisma });
  const ctrl = proxyquire('../src/controllers/contractsController', {
    '../lib/prisma': prisma,
    '../services/adjustmentService': adjustmentService,
    '../services/contractService': { enrichContract: (c) => c },
    '../utils/asyncHandler': (fn) => fn,
  });
  await prisma.property.create({ data: { id: 'prop', groupId: 'g1' } });
  await prisma.tenant.create({ data: { id: 'lopez', groupId: 'g1', name: 'Mariana Lopez' } });
  for (const f of [1, 3, 4, 6, 12]) {
    await prisma.adjustmentIndex.create({ data: { id: `idx-${f}`, groupId: 'g1', frequencyMonths: f } });
  }
  await prisma.adjustmentIndex.create({ data: { id: 'idx-ajeno', groupId: 'g2', frequencyMonths: 3 } });
  return { prisma, ctrl };
}

// Llama al controller. Un error que llega a next() es un 500 para el usuario: falla el test.
async function create(ctrl, body) {
  const res = {
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
  await ctrl.createContract(
    {
      params: { groupId: 'g1' },
      body: {
        contractType: 'INQUILINO', tenantIds: ['lopez'], propertyId: 'prop',
        startDate: monthStart(0), durationMonths: 24, currentMonth: 1, baseRent: 500000,
        adjustmentIndexId: null, punitoryStartDay: 10, punitoryPercent: 0.006,
        ...body,
      },
    },
    res,
    (err) => { throw err; }
  );
  return res;
}

describe('createContract', () => {
  test('caso Lopez: índice trimestral en una propiedad con contrato rescindido → 201', async () => {
    const { prisma, ctrl } = await buildEnv();
    await prisma.contract.create({
      data: {
        id: 'oliva', groupId: 'g1', propertyId: 'prop', contractType: 'INQUILINO', active: true,
        startDate: new Date(`${monthStart(-8)}T12:00:00Z`), durationMonths: 24,
        rescindedAt: new Date(`${monthStart(-1)}T12:00:00Z`),
      },
    });

    const res = await create(ctrl, { adjustmentIndexId: 'idx-3' });

    assert.equal(res.statusCode, 201);
    const c = prisma.contract._rows.find((r) => r.id !== 'oliva');
    assert.equal(c.tenantId, 'lopez');
    assert.equal(c.adjustmentIndexId, 'idx-3');
    assert.equal(c.startMonth, 1);
    assert.equal(c.nextAdjustmentMonth, 4);

    const history = prisma.rentHistory._rows;
    assert.equal(history.length, 1);
    assert.equal(history[0].contractId, c.id);
    assert.equal(history[0].effectiveFromMonth, 1);
    assert.equal(history[0].rentAmount, 500000);
    assert.equal(history[0].reason, 'INICIAL');
  });

  // [descripción, meses hasta el inicio, mes actual declarado, frecuencia, startMonth, próximo ajuste]
  const CASES = [
    ['inicio este mes, mensual', 0, 1, 1, 1, 2],
    ['inicio este mes, trimestral', 0, 1, 3, 1, 4],
    ['inicio este mes, cuatrimestral', 0, 1, 4, 1, 5],
    ['inicio este mes, semestral', 0, 1, 6, 1, 7],
    ['inicio en 2 meses, mensual', 2, 1, 1, 1, 2],
    ['inicio en 2 meses, trimestral', 2, 1, 3, 1, 4],
    ['inicio en 2 meses, semestral', 2, 1, 6, 1, 7],
    ['empezó hace 2 meses (mes 3), mensual', -2, 3, 1, 1, 4],
    ['empezó hace 2 meses (mes 3), trimestral', -2, 3, 3, 1, 4],
    ['empezó hace 4 meses (mes 5), trimestral: ya pasó el primero', -4, 5, 3, 1, 7],
    ['empezó hace 5 meses (mes 6), cuatrimestral: ya pasó el primero', -5, 6, 4, 1, 9],
    ['cargado a mitad de camino: inicio este mes en el mes 5', 0, 5, 3, 5, 8],
    ['cargado a mitad de camino: empezó hace 2 meses, mes 6', -2, 6, 3, 4, 7],
  ];
  for (const [name, offset, currentMonth, freq, startMonth, next] of CASES) {
    test(`con índice: ${name} → próximo ajuste en el mes ${next}`, async () => {
      const { prisma, ctrl } = await buildEnv();
      const res = await create(ctrl, {
        startDate: monthStart(offset), currentMonth, adjustmentIndexId: `idx-${freq}`,
      });
      assert.equal(res.statusCode, 201);
      const [c] = prisma.contract._rows;
      assert.equal(c.startMonth, startMonth);
      assert.equal(c.nextAdjustmentMonth, next);
      assert.equal(prisma.rentHistory._rows[0].effectiveFromMonth, startMonth);
    });
  }

  test('índice con frecuencia mayor que la duración: se crea sin próximo ajuste', async () => {
    const { prisma, ctrl } = await buildEnv();
    const res = await create(ctrl, { durationMonths: 6, adjustmentIndexId: 'idx-12' });
    assert.equal(res.statusCode, 201);
    assert.equal(prisma.contract._rows[0].nextAdjustmentMonth, null);
  });

  test('sin índice: se crea sin próximo ajuste', async () => {
    const { prisma, ctrl } = await buildEnv();
    const res = await create(ctrl, {});
    assert.equal(res.statusCode, 201);
    assert.equal(prisma.contract._rows[0].adjustmentIndexId, null);
    assert.equal(prisma.contract._rows[0].nextAdjustmentMonth, null);
  });

  test('PROPIETARIO: se crea sólo con la propiedad, alquiler 0', async () => {
    const { prisma, ctrl } = await buildEnv();
    const res = await create(ctrl, {
      contractType: 'PROPIETARIO', tenantIds: [], baseRent: 0,
      startDate: undefined, durationMonths: undefined,
    });
    assert.equal(res.statusCode, 201);
    assert.equal(prisma.contract._rows[0].baseRent, 0);
    assert.equal(prisma.contract._rows[0].nextAdjustmentMonth, null);
  });

  for (const [name, id] of [['de otro grupo', 'idx-ajeno'], ['inexistente', 'no-existe']]) {
    test(`índice ${name}: 400 y no se crea nada`, async () => {
      const { prisma, ctrl } = await buildEnv();
      const res = await create(ctrl, { adjustmentIndexId: id });
      assert.equal(res.statusCode, 400);
      assert.equal(prisma.contract._rows.length, 0);
      assert.equal(prisma.rentHistory._rows.length, 0);
    });
  }
});
