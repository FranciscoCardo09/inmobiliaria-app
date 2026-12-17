/*
 * Alta de contrato por el controller real contra Postgres (caso Mariana Lopez,
 * dic-2026: con índice de ajuste daba 500). Complementa tests/contractCreate.test.js:
 * acá se validan las FK, los includes y los contractTenants que el fake no resuelve.
 */
const test = require('node:test');
const assert = require('node:assert');
const prisma = require('./prismaClient');
const { createGroup, createProperty, createTenant, cleanupGroup } = require('./fixtures');
const { createContract } = require('../../src/controllers/contractsController');

const now = new Date();
const thisMonth = new Date(Date.UTC(now.getFullYear(), now.getMonth(), 1, 12)).toISOString().slice(0, 10);

function post(groupId, body) {
  return new Promise((resolve, reject) => {
    const res = {
      status(c) { this.statusCode = c; return this; },
      json(b) { resolve({ status: this.statusCode, body: b }); return this; },
    };
    createContract({ params: { groupId }, body }, res, reject);
  });
}

test('alta con índice de ajuste: 201, próximo ajuste, inquilinos e historial guardados', async () => {
  const group = await createGroup(prisma);
  try {
    const property = await createProperty(prisma, group.id);
    const t1 = await createTenant(prisma, group.id);
    const t2 = await createTenant(prisma, group.id);
    const index = await prisma.adjustmentIndex.create({
      data: { groupId: group.id, name: 'IPC Trimestral', frequencyMonths: 3 },
    });

    const { status, body } = await post(group.id, {
      contractType: 'INQUILINO', tenantIds: [t1.id, t2.id], propertyId: property.id,
      startDate: thisMonth, durationMonths: 24, currentMonth: 1, baseRent: 500000,
      adjustmentIndexId: index.id, punitoryStartDay: 10, punitoryPercent: 0.006,
      pagaIva: false, observations: '', comprobantes: [],
    });

    assert.strictEqual(status, 201);
    assert.deepStrictEqual(body.data.tenants.map((t) => t.id), [t1.id, t2.id]);

    const saved = await prisma.contract.findUnique({
      where: { id: body.data.id }, include: { contractTenants: true, rentHistory: true },
    });
    assert.strictEqual(saved.adjustmentIndexId, index.id);
    assert.strictEqual(saved.startMonth, 1);
    assert.strictEqual(saved.nextAdjustmentMonth, 4);
    assert.strictEqual(saved.contractTenants.length, 2);
    assert.strictEqual(saved.rentHistory.length, 1);
    assert.strictEqual(saved.rentHistory[0].rentAmount, 500000);
  } finally {
    await cleanupGroup(prisma, group.id);
  }
});

test('alta de obligación de propietario, sin inquilinos ni índice: 201', async () => {
  const group = await createGroup(prisma);
  try {
    const property = await createProperty(prisma, group.id);
    const { status, body } = await post(group.id, {
      contractType: 'PROPIETARIO', tenantIds: [], propertyId: property.id,
      startDate: thisMonth, durationMonths: 120, currentMonth: 1, baseRent: 0, adjustmentIndexId: null,
    });
    assert.strictEqual(status, 201);
    assert.deepStrictEqual(body.data.tenants, []);
  } finally {
    await cleanupGroup(prisma, group.id);
  }
});

test.after(async () => {
  await prisma.$disconnect();
});
