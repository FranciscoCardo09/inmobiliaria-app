'use strict';

/**
 * Control Mensual tiene la palabra: la Liquidación NUNCA puede decir otra cosa.
 *
 * A diferencia de `consistenciaControlLiquidacion.test.js` (que replica a mano la
 * fórmula de Control Mensual y por eso no vio nada), acá el lado "Control Mensual"
 * es la función REAL que usa la pantalla: `computeRecordLiveFigures`
 * (monthlyRecordService.js). Si alguien vuelve a calcular algo por su cuenta en
 * `buildLiquidacionFromRecord`, estos tests fallan.
 *
 * Cada caso es un mes real de producción (2026-12-01) donde los dos reportes
 * diferían:
 *   - Márquez Gómez nov-2026: Deuda abierta con mora ya cobrada. Liquidación decía
 *     "Punitorios (31 días) $4.896" y PAGADO; Control Mensual $99.428 y debe $4.896.
 *   - Vanadia oct-2026: cargo OTROS (multa de rescisión $301.262) que la
 *     Liquidación no listaba.
 *   - Diego Cala abr-2026: `ivaAmount` guardado viejo; Control Mensual usa el vivo.
 *   - Ciuro jul-2026: Deuda saldada con crédito; saldo a favor $136.760 en vez de $5.027.
 *
 * Run with: cd inmobiliaria-app/backend && npm test
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { buildLiquidacionFromRecord } = require('../src/services/reportDataService');
const { computeRecordLiveFigures } = require('../src/services/monthlyRecordService');

const EMPRESA = {
  nombre: 'Test Inmobiliaria', subtitulo: '', direccion: '', ciudad: '',
  telefono: '', email: '', cuit: '', currency: 'ARS', banco: {},
};

const makeContract = (overrides = {}) => ({
  id: 'c-1',
  contractType: 'INQUILINO',
  active: true,
  tenant: null,
  contractTenants: [{ isPrimary: true, tenant: { name: 'Inquilino', dni: '1', email: null, phone: null } }],
  property: {
    address: 'Calle 123', floor: null, apartment: null,
    owner: { name: 'Propietario', dni: '2', email: null, phone: null, transferBeneficiary: null },
    transferBeneficiary: null,
  },
  rentHistory: [],
  debts: [],
  punitoryStartDay: 6,
  punitoryGraceDay: 10,
  punitoryPercent: 0.006,
  startMonth: 1,
  durationMonths: 36,
  startDate: new Date('2023-12-01T12:00:00.000Z'),
  ...overrides,
});

const makeRecord = (overrides = {}) => ({
  id: 'mr-1',
  contractId: 'c-1',
  monthNumber: 1,
  periodMonth: 1,
  periodYear: 2026,
  rentAmount: 100000,
  servicesTotal: 0,
  previousBalance: 0,
  punitoryAmount: 0,
  punitoryDays: 0,
  punitoryForgiven: false,
  balanceForgiven: 0,
  includeIva: false,
  ivaAmount: 0,
  totalDue: 100000,
  amountPaid: 0,
  balance: -100000,
  fullPaymentDate: null,
  status: 'PENDING',
  isPaid: false,
  isCancelled: false,
  isPostExpiry: false,
  services: [],
  transactions: [],
  debt: null,
  ...overrides,
});

// Datos de deuda precargados (como hace getOrCreateMonthlyRecords) para no tocar la base.
const preloadFor = (record, contract) => ({
  contractMap: new Map([[contract.id, contract]]),
  holidayMap: new Map([[record.periodYear, []], [new Date().getFullYear(), []]]),
  monthlyRecordMap: new Map([[record.id, record]]),
});

/**
 * Calcula los dos lados para el MISMO registro y exige que coincidan en todo lo
 * que muestran las dos pantallas.
 */
const compararConControlMensual = async (record, contract) => {
  const debtPreloaded = preloadFor(record, contract);
  const cm = await computeRecordLiveFigures(record, contract, [], { debtPreloaded });
  const liq = await buildLiquidacionFromRecord(
    { ...record, contract },
    EMPRESA,
    record.periodMonth,
    record.periodYear,
    { holidays: [], debtPreloaded },
  );

  const cmNeto = Math.round((cm.totalMes - (record.previousBalance || 0)) * 100) / 100;
  const cmDebe = cm.balanceReal < 0 ? -cm.balanceReal : 0;
  const cmAFavor = cm.balanceReal > 0 ? cm.balanceReal : 0;

  const near = (a, b, msg) => assert.ok(Math.abs((a || 0) - (b || 0)) <= 1, `${msg}: Liquidación ${a} vs Control Mensual ${b}`);
  near(liq.punitoryAmount, cm.totalPunitoriosHistoricos, 'punitorios');
  near(liq.total, cmNeto, 'total del mes');
  near(liq.amountPaid, cm.totalAbonado, 'pagado');
  near(liq.pendingAmount, cmDebe, 'pendiente');
  near(liq.saldoAFavor, cmAFavor, 'saldo a favor');

  const pun = liq.conceptos.find((c) => /Punitorios/.test(c.concepto));
  if (cm.totalPunitoriosHistoricos > 0) {
    assert.ok(pun, 'la Liquidación debe listar los punitorios');
    assert.match(pun.concepto, new RegExp(`\\(${cm.livePunitoryDays} días\\)`), 'mismos días de mora');
  }
  return { cm, liq };
};

describe('Liquidación == Control Mensual (casos reales de producción)', () => {
  test('Deuda abierta con mora ya cobrada: punitorio BRUTO, no sólo la parte impaga (Márquez nov-2026)', async () => {
    const contract = makeContract();
    const record = makeRecord({
      monthNumber: 36, periodMonth: 11, periodYear: 2026,
      rentAmount: 787763, punitoryAmount: 94532, totalDue: 887191.28,
      amountPaid: 882295, balance: -4896.28, status: 'PARTIAL',
      transactions: [{
        id: 'tx-1', createdAt: new Date('2026-12-01T14:39:46Z'),
        paymentDate: new Date('2026-11-26T12:00:00.000Z'), amount: 882295,
        punitoryAmount: 94532, punitoryForgiven: false,
        concepts: [
          { type: 'ALQUILER_DEUDA', amount: 787763 },
          { type: 'PUNITORIOS', amount: 94532 },
        ],
      }],
      debt: {
        id: 'd-1', contractId: 'c-1', monthlyRecordId: 'mr-1',
        periodMonth: 11, periodYear: 2026,
        originalAmount: 905927.45, unpaidRentAmount: 787763, unpaidServicesAmount: 0,
        previousRecordPayment: 0, appliedCredit: 0,
        accumulatedPunitory: 99258.14, currentTotal: 4726.14, amountPaid: 882295,
        punitoryPercent: 0.006,
        punitoryStartDate: new Date('2026-11-01T00:00:00.000Z'),
        lastPaymentDate: new Date('2026-11-26T00:00:00.000Z'),
        status: 'PARTIAL',
        payments: [{
          paymentDate: new Date('2026-11-26T00:00:00.000Z'), amount: 882295,
          punitoryAtPayment: 99258.14, punitoryBefore: 118164.45,
        }],
      },
    });

    const { liq } = await compararConControlMensual(record, contract);
    // El bug: mostraba sólo lo impago ($4.896) y daba el mes por PAGADO.
    assert.ok(liq.punitoryAmount > 94532, `punitorio ${liq.punitoryAmount} debe incluir lo ya cobrado ($94.532)`);
    assert.notEqual(liq.paymentStatus, 'PAGADO');
    assert.ok(liq.pendingAmount > 1, 'todavía debe la mora impaga');
  });

  test('cargos OTROS (multa de rescisión) se listan y suman al total (Vanadia oct-2026)', async () => {
    const contract = makeContract({ durationMonths: 24 });
    const record = makeRecord({
      monthNumber: 24, periodMonth: 10, periodYear: 2026,
      rentAmount: 60252.3, servicesTotal: 301262, totalDue: 361514.3, balance: -361514.3,
      services: [{ id: 's-1', amount: 301262, conceptType: { name: 'MULTA_RESCISION', label: 'Multa Rescisión', category: 'OTROS' } }],
    });

    const { liq } = await compararConControlMensual(record, contract);
    assert.ok(liq.conceptos.some((c) => c.importe === 301262), 'el cargo OTROS debe figurar en la Liquidación');
  });

  test('saldo pendiente del mes anterior y GASTO también cuentan', async () => {
    const contract = makeContract();
    const record = makeRecord({
      rentAmount: 636240, servicesTotal: 21007, totalDue: 657247, balance: -657247,
      services: [
        { id: 's-1', amount: 7, conceptType: { name: 'SALDO_PENDIENTE_MES_ANTERIOR', label: 'Saldo pendiente', category: 'OTROS' } },
        { id: 's-2', amount: 18000, conceptType: { name: 'AGUA', label: 'Agua', category: 'SERVICIO' } },
        { id: 's-3', amount: 3000, conceptType: { name: 'EXPENSAS', label: 'Expensas', category: 'GASTO' } },
      ],
    });
    await compararConControlMensual(record, contract);
  });

  test('IVA guardado viejo: se usa el mismo IVA que Control Mensual (Diego Cala abr-2026)', async () => {
    const contract = makeContract();
    const record = makeRecord({
      rentAmount: 986580, includeIva: true, ivaAmount: 125379.45, // guardado de un alquiler anterior
      totalDue: 986580, balance: -986580,
    });
    const { liq } = await compararConControlMensual(record, contract);
    const iva = liq.conceptos.find((c) => c.concepto.startsWith('IVA'));
    assert.equal(iva.importe, 207181.8);
  });

  test('Deuda saldada con crédito: saldo a favor neto de la mora (Ciuro jul-2026)', async () => {
    const contract = makeContract({ punitoryStartDay: 1, durationMonths: 24, startDate: new Date('2026-04-01T12:00:00.000Z') });
    const record = makeRecord({
      monthNumber: 4, periodMonth: 7, periodYear: 2026,
      rentAmount: 708240, previousBalance: 845000, totalDue: 0, amountPaid: 0,
      balance: 136760, // guardado: no incluye la mora de la Deuda
      status: 'COMPLETE', isPaid: true, isCancelled: true,
      fullPaymentDate: new Date('2026-08-27T19:13:08.307Z'),
      debt: {
        id: 'd-1', contractId: 'c-1', monthlyRecordId: 'mr-1',
        periodMonth: 7, periodYear: 2026,
        originalAmount: 839972.64, unpaidRentAmount: 708240, unpaidServicesAmount: 0,
        previousRecordPayment: 0, appliedCredit: 845000,
        accumulatedPunitory: 131732.64, currentTotal: 0, amountPaid: 0,
        punitoryPercent: 0.006,
        punitoryStartDate: new Date('2026-07-01T00:00:00.000Z'),
        lastPaymentDate: null, status: 'PAID', payments: [],
      },
    });
    const { liq } = await compararConControlMensual(record, contract);
    assert.ok(Math.abs(liq.saldoAFavor - 5027.36) <= 1, `saldo a favor ${liq.saldoAFavor}, esperado $5.027,36`);
  });

  test('mes abierto en mora sin Deuda, sin pagos', async () => {
    const contract = makeContract();
    const record = makeRecord({ periodMonth: 10, periodYear: 2026, rentAmount: 500000, totalDue: 500000, balance: -500000 });
    await compararConControlMensual(record, contract);
  });

  test('mes pagado completo con punitorios cobrados', async () => {
    const contract = makeContract();
    const record = makeRecord({
      periodMonth: 10, periodYear: 2026, rentAmount: 500000, amountPaid: 512000,
      punitoryAmount: 12000, punitoryDays: 4, totalDue: 512000, balance: 0,
      status: 'COMPLETE', isPaid: true, isCancelled: true,
      transactions: [{
        id: 'tx-1', createdAt: new Date('2026-10-14T15:00:00Z'),
        paymentDate: new Date('2026-10-14T12:00:00Z'), amount: 512000,
        punitoryAmount: 12000, punitoryForgiven: false,
        concepts: [{ type: 'ALQUILER', amount: 500000 }, { type: 'PUNITORIOS', amount: 12000 }],
      }],
    });
    await compararConControlMensual(record, contract);
  });
});
