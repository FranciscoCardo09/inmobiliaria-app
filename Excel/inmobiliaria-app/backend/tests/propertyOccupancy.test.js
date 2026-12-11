const test = require('node:test');
const assert = require('node:assert');
const proxyquire = require('proxyquire').noCallThru();
const { makeFakePrisma } = require('./helpers/fakePrisma');
const {
  contractEndDate,
  rangesOverlap,
  findOverlappingContract,
  occupancyConflictMessage,
} = require('../src/services/propertyOccupancy');

// ============================================================================
// Caso Rivarola (Av figueroa Alcorta 482 Dto1, dic-2026): el contrato venció el
// 31/08/2026 y en la base seguía `active: true` (un vencimiento nunca pone
// active=false). Los 3 chequeos de "propiedad ocupada" filtraban solo por
// active, así que la propiedad quedaba bloqueada para siempre: "Esta propiedad
// ya tiene un contrato activo". En producción había 19 propiedades así.
//
// Regla nueva: bloquea solo un contrato del mismo tipo, active, no rescindido,
// cuyo rango de fechas SE SUPERPONE con el del contrato nuevo.
// ============================================================================

const noon = (s) => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
};

// ── Funciones puras ─────────────────────────────────────────────────────────

test('contractEndDate: 01/09/2024 × 24 meses vence el 31/08/2026', () => {
  const end = contractEndDate({ startDate: noon('2024-09-01'), durationMonths: 24 });
  assert.equal(end.toISOString().slice(0, 10), '2026-08-31');
});

test('contractEndDate: 01/03/2024 × 12 vence el 28/02/2025; 01/03/2023 × 12 vence el 29/02/2024 (bisiesto)', () => {
  assert.equal(contractEndDate({ startDate: noon('2024-03-01'), durationMonths: 12 }).toISOString().slice(0, 10), '2025-02-28');
  assert.equal(contractEndDate({ startDate: noon('2023-03-01'), durationMonths: 12 }).toISOString().slice(0, 10), '2024-02-29');
});

test('rangesOverlap: fin 31/08 e inicio 01/09 NO se superponen; el mismo día SÍ', () => {
  const s = noon('2024-09-01');
  const e = noon('2026-08-31');
  assert.equal(rangesOverlap(s, e, noon('2026-09-01'), noon('2028-08-31')), false);
  assert.equal(rangesOverlap(s, e, noon('2026-08-31'), noon('2028-08-30')), true);
  // Fecha vieja guardada a medianoche UTC contra una a mediodía: compara por día.
  assert.equal(rangesOverlap(s, new Date('2026-08-31T00:00:00Z'), noon('2026-09-01'), noon('2028-08-31')), false);
});

test('rangesOverlap: un contrato futuro programado se superpone con uno que lo abarca', () => {
  assert.equal(rangesOverlap(noon('2027-03-01'), noon('2029-02-28'), noon('2026-12-01'), noon('2028-11-30')), true);
});

test('findOverlappingContract: ignora vencidos, rescindidos, de otro tipo y de otra propiedad', async () => {
  const prisma = makeFakePrisma();
  const base = { groupId: 'g1', active: true, rescindedAt: null, durationMonths: 24 };
  await prisma.contract.create({ data: { ...base, id: 'vencido', propertyId: 'p1', contractType: 'INQUILINO', startDate: noon('2024-09-01') } });
  await prisma.contract.create({ data: { ...base, id: 'rescindido', propertyId: 'p1', contractType: 'INQUILINO', startDate: noon('2026-01-01'), rescindedAt: noon('2026-06-15') } });
  await prisma.contract.create({ data: { ...base, id: 'propietario', propertyId: 'p1', contractType: 'PROPIETARIO', startDate: noon('2026-01-01'), durationMonths: 120 } });
  await prisma.contract.create({ data: { ...base, id: 'otra-prop', propertyId: 'p2', contractType: 'INQUILINO', startDate: noon('2026-01-01') } });

  const hit = await findOverlappingContract(prisma, {
    propertyId: 'p1', contractType: 'INQUILINO', startDate: noon('2026-12-01'), durationMonths: 24,
  });
  assert.equal(hit, null);
});

test('findOverlappingContract: un contrato vigente se detecta; excludeId lo ignora', async () => {
  const prisma = makeFakePrisma();
  await prisma.contract.create({ data: { id: 'vigente', groupId: 'g1', propertyId: 'p1', contractType: 'INQUILINO', active: true, rescindedAt: null, startDate: noon('2026-01-01'), durationMonths: 24 } });

  const args = { propertyId: 'p1', contractType: 'INQUILINO', startDate: noon('2026-12-01'), durationMonths: 24 };
  assert.equal((await findOverlappingContract(prisma, args)).id, 'vigente');
  assert.equal(await findOverlappingContract(prisma, { ...args, excludeId: 'vigente' }), null);
});

test('findOverlappingContract: contrato con fechas rotas se toma como que ocupa', async () => {
  const prisma = makeFakePrisma();
  await prisma.contract.create({ data: { id: 'roto', propertyId: 'p1', contractType: 'INQUILINO', active: true, rescindedAt: null } });
  const hit = await findOverlappingContract(prisma, { propertyId: 'p1', contractType: 'INQUILINO', startDate: noon('2026-12-01'), durationMonths: 24 });
  assert.equal(hit.id, 'roto');
});

test('occupancyConflictMessage: nombra al inquilino y las fechas del contrato que bloquea', () => {
  const msg = occupancyConflictMessage({ startDate: noon('2024-09-01'), durationMonths: 24, tenant: { name: 'Rivarola Lucia Joana ' } }, 'INQUILINO');
  assert.match(msg, /Rivarola Lucia Joana vigente/);
  assert.match(msg, /01\/09\/2024/);
  assert.match(msg, /31\/08\/2026/);
});

// ── Controller ──────────────────────────────────────────────────────────────

function buildEnv() {
  const prisma = makeFakePrisma();
  const contractService = proxyquire('../src/services/contractService', { '../lib/prisma': prisma });
  const controllerStubs = {
    '../lib/prisma': prisma,
    '../services/contractService': contractService,
    '../services/adjustmentService': {
      calculateNextAdjustmentMonth: () => null,
      isAdjustmentMonth: () => false,
    },
    '../services/unclosedMonths': { ensureDebtsAfterMutation: async () => {} },
    '../services/monthlyRecordService': {
      repairContractRecordMonthNumbers: async () => ({ updated: 0, deleted: 0, paidOrphans: [] }),
    },
    '../utils/dateUtils': {
      parseLocalDate: (s) => (s ? noon(String(s).replace(/T.*/, '')) : new Date()),
      getTodayLocalString: () => new Date().toISOString().slice(0, 10),
      getPeriodLabel: () => '',
      calculateCurrentContractMonth: () => 1,
    },
    '../utils/asyncHandler': (fn) => fn,
    '../utils/apiResponse': {
      success: (res, body) => res.send({ ok: true, data: body }),
      created: (res, body, msg) => res.send({ ok: true, data: body, msg }),
      badRequest: (res, msg) => res.send({ ok: false, error: msg, status: 400 }),
      notFound: (res, msg) => res.send({ ok: false, error: msg, status: 404 }),
      conflict: (res, msg) => res.send({ ok: false, error: msg, status: 409 }),
    },
  };
  const contractsController = proxyquire('../src/controllers/contractsController', controllerStubs);
  return { prisma, contractsController };
}

function fakeRes() {
  return { send(payload) { this.payload = payload; return this; } };
}

async function seedRivarola(prisma, overrides = {}) {
  await prisma.property.create({ data: { id: 'p1', groupId: 'g1', address: 'Av figueroa Alcorta 482 Dto1' } });
  await prisma.tenant.create({ data: { id: 't-rivarola', groupId: 'g1', name: 'Rivarola Lucia Joana' } });
  await prisma.tenant.create({ data: { id: 't-nuevo', groupId: 'g1', name: 'Inquilino Nuevo' } });
  await prisma.contract.create({
    data: {
      id: 'c-rivarola', groupId: 'g1', propertyId: 'p1', tenantId: 't-rivarola',
      tenant: { name: 'Rivarola Lucia Joana' },
      contractType: 'INQUILINO', active: true, rescindedAt: null, renewedAt: null,
      startDate: noon('2024-09-01'), durationMonths: 24, startMonth: 1, currentMonth: 24,
      baseRent: 100000, ...overrides,
    },
  });
}

const run = async (fn, req) => {
  const res = fakeRes();
  let err = null;
  await fn(req, res, (e) => { err = e; });
  if (err) throw err;
  return res.payload;
};

test('Caso Rivarola — createContract: un contrato VENCIDO (active=true) ya no bloquea la propiedad', async () => {
  const { prisma, contractsController } = buildEnv();
  await seedRivarola(prisma);

  const payload = await run(contractsController.createContract, {
    params: { groupId: 'g1' },
    body: { tenantId: 't-nuevo', propertyId: 'p1', startDate: '2026-12-01', durationMonths: 24, baseRent: 500000 },
  });

  assert.notEqual(payload.status, 409, `no debería bloquear: ${payload.error}`);
  assert.equal(payload.ok, true, JSON.stringify(payload));
  // El contrato vencido NO se toca: conserva su historial.
  const old = await prisma.contract.findUnique({ where: { id: 'c-rivarola' } });
  assert.equal(old.active, true);
});

test('Caso Rivarola — assignTenantToProperty: un contrato VENCIDO ya no bloquea', async () => {
  const { prisma, contractsController } = buildEnv();
  await seedRivarola(prisma);

  const res = fakeRes();
  // El fake de prisma no arma la relación anidada `contractTenants` del
  // include, así que la respuesta final puede fallar DESPUÉS del chequeo de
  // ocupación. Lo que importa es que se haya creado el contrato.
  await contractsController.assignTenantToProperty({
    params: { groupId: 'g1', propertyId: 'p1' },
    body: { tenantId: 't-nuevo', startDate: '2026-12-01', durationMonths: 24, baseRent: 500000 },
  }, res, () => {});

  assert.notEqual(res.payload?.status, 409, `no debería bloquear: ${res.payload?.error}`);
  const created = await prisma.contract.findMany({ where: { propertyId: 'p1', tenantId: 't-nuevo' } });
  assert.equal(created.length, 1, 'debió crearse el contrato nuevo');
});

test('createContract: el contrato nuevo que empieza ANTES del vencimiento sí choca, y el mensaje dice con quién', async () => {
  const { prisma, contractsController } = buildEnv();
  await seedRivarola(prisma);

  const payload = await run(contractsController.createContract, {
    params: { groupId: 'g1' },
    body: { tenantId: 't-nuevo', propertyId: 'p1', startDate: '2026-08-01', durationMonths: 24, baseRent: 500000 },
  });

  assert.equal(payload.status, 409);
  assert.match(payload.error, /Rivarola Lucia Joana/);
  assert.match(payload.error, /31\/08\/2026/);
});

test('assignTenantToProperty: un contrato VIGENTE sigue bloqueando (409)', async () => {
  const { prisma, contractsController } = buildEnv();
  await seedRivarola(prisma, { startDate: noon('2026-01-01') });

  const payload = await run(contractsController.assignTenantToProperty, {
    params: { groupId: 'g1', propertyId: 'p1' },
    body: { tenantId: 't-nuevo', startDate: '2026-12-01', durationMonths: 24, baseRent: 500000 },
  });

  assert.equal(payload.status, 409);
  assert.match(payload.error, /Rivarola Lucia Joana/);
});

test('renewContract: otro contrato VENCIDO del mismo tipo en la propiedad no bloquea la renovación', async () => {
  const { prisma, contractsController } = buildEnv();
  await seedRivarola(prisma);
  // El contrato a renovar: otro inquilino, también vencido.
  await prisma.contract.create({
    data: {
      id: 'c-otro', groupId: 'g1', propertyId: 'p1', tenantId: 't-nuevo',
      contractType: 'INQUILINO', active: true, rescindedAt: null, renewedAt: null, renewedFromContractId: null,
      startDate: noon('2024-10-01'), durationMonths: 24, startMonth: 1, currentMonth: 1,
      baseRent: 100000, punitoryStartDay: 10, punitoryPercent: 0.006, pagaIva: false, comprobantes: [],
    },
  });
  await prisma.contractTenant.create({ data: { contractId: 'c-otro', tenantId: 't-nuevo', isPrimary: true } });

  const payload = await run(contractsController.renewContract, {
    params: { groupId: 'g1', id: 'c-otro' },
    body: { startDate: '2026-10-01', durationMonths: 24, baseRent: 150000 },
  });

  assert.notEqual(payload.error, 'Ya existe otro contrato activo del mismo tipo para esta propiedad');
  assert.equal(payload.ok, true, JSON.stringify(payload));
});
