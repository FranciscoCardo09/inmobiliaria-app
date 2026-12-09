'use strict';

/**
 * Liquidación de un inquilino renovado: al pedir el contrato VIGENTE hay que traer también los
 * pagos del contrato viejo (caso Chividini, Los Pinos 3989 T1 PB D, nov-2026: el pago de
 * $698.241 vive en el contrato renovado y el reporte decía "no hay pagos").
 *
 * Run: cd inmobiliaria-app/backend && node --test tests/liquidacionCadenaRenovacion.test.js
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const proxyquire = require('proxyquire').noCallThru();
const { makeFakePrisma } = require('./helpers/fakePrisma');

async function seed(prisma) {
  // A (viejo) → B (renovado de A) → D (renovado de B); C no tiene relación; E es de otro grupo.
  const rows = [
    { id: 'A', groupId: 'g1', renewedFromContractId: null },
    { id: 'B', groupId: 'g1', renewedFromContractId: 'A' },
    { id: 'C', groupId: 'g1', renewedFromContractId: null },
    { id: 'D', groupId: 'g1', renewedFromContractId: 'B' },
    { id: 'E', groupId: 'g2', renewedFromContractId: null },
  ];
  for (const r of rows) await prisma.contract.create({ data: r });
}

function load(prisma) {
  return proxyquire('../src/services/liquidacionPorFecha', { '../lib/prisma': prisma });
}

test('expandRenewalChain: desde el vigente trae toda la cadena (antecesores y sucesores)', async () => {
  const prisma = makeFakePrisma();
  await seed(prisma);
  const { expandRenewalChain } = load(prisma);
  assert.deepEqual((await expandRenewalChain('g1', ['D'])).sort(), ['A', 'B', 'D']);
  assert.deepEqual((await expandRenewalChain('g1', ['B'])).sort(), ['A', 'B', 'D']);
  assert.deepEqual((await expandRenewalChain('g1', ['A'])).sort(), ['A', 'B', 'D']);
});

test('expandRenewalChain: un contrato sin renovaciones queda solo', async () => {
  const prisma = makeFakePrisma();
  await seed(prisma);
  const { expandRenewalChain } = load(prisma);
  assert.deepEqual(await expandRenewalChain('g1', ['C']), ['C']);
});

test('expandRenewalChain: no cruza grupos ni inventa ids inexistentes', async () => {
  const prisma = makeFakePrisma();
  await seed(prisma);
  const { expandRenewalChain } = load(prisma);
  assert.deepEqual(await expandRenewalChain('g1', ['E']), []);
  assert.deepEqual(await expandRenewalChain('g1', ['NO-EXISTE']), []);
});

test('expandRenewalChain: varios ids se unen sin duplicar', async () => {
  const prisma = makeFakePrisma();
  await seed(prisma);
  const { expandRenewalChain } = load(prisma);
  assert.deepEqual((await expandRenewalChain('g1', ['D', 'C', 'A'])).sort(), ['A', 'B', 'C', 'D']);
});

test('vigenteDe: el inquilino renovado es UNA fila, identificada por el contrato vigente', async () => {
  const { vigenteDe } = require('../src/services/liquidacionPorFecha');
  // A (2023) → B (2024) → D (2025); C independiente.
  const index = {
    parent: new Map([['A', null], ['B', 'A'], ['C', null], ['D', 'B']]),
    children: new Map([['A', ['B']], ['B', ['D']]]),
    start: new Map([['A', new Date('2023-07-01')], ['B', new Date('2024-07-01')], ['C', new Date('2024-01-01')], ['D', new Date('2025-07-01')]]),
  };
  assert.equal(vigenteDe(index, 'A'), 'D');
  assert.equal(vigenteDe(index, 'B'), 'D');
  assert.equal(vigenteDe(index, 'D'), 'D');
  assert.equal(vigenteDe(index, 'C'), 'C');
});
