'use strict';

/**
 * Liquidación por fecha de pago — funciones puras (sin base):
 *   - buildPagadoDelMes: lo pagado EN el mes para un mes de origen, en renglones.
 *   - calcHonorarios: regla DESCUENTO resta / BONIFICACION no resta (2026-08-17), descuento
 *     manual, gastos a mi cargo, sin cobros → sin honorarios.
 *   - liquidacionDisplayLines y computeGrandTotals (backend == frontend).
 *
 * Invariante en TODOS los casos: Σ renglones del mes = efectivo recibido para ese mes
 * (menos lo que quedó como saldo a favor).
 *
 * Run: cd inmobiliaria-app/backend && node --test tests/liquidacionPorFecha.test.js
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { pathToFileURL } = require('url');

const {
  buildPagadoDelMes, calcHonorarios, liquidacionDisplayLines, liquidacionBox, computeGrandTotalsPorFecha,
} = require('../src/services/liquidacionPorFecha');

const MONTH_START = new Date(2026, 10, 1); // Noviembre 2026
const near = (a, b, msg) => assert.ok(Math.abs((a || 0) - (b || 0)) <= 0.01, `${msg}: ${a} vs ${b}`);
const svc = (id, name, amount, category = 'SERVICIO', label = name) => ({ id, amount, conceptType: { name, label, category } });
let txId = 0;
const tx = (date, amount, concepts, extra = {}) => ({
  id: `tx${++txId}`, paymentDate: new Date(`${date}T12:00:00`), createdAt: new Date(`${date}T15:00:00`),
  amount, paymentMethod: 'TRANSFERENCIA', punitoryForgiven: false, concepts, ...extra,
});
const record = (o = {}) => ({
  id: 'r1', periodMonth: 11, periodYear: 2026, monthNumber: 5, rentAmount: 100000, includeIva: false,
  previousBalance: 0, punitoryDays: 0, services: [], transactions: [], debt: null, ...o,
});
const CONTRACT = { rentHistory: [] };
const sumLines = (p) => Math.round(p.renglones.reduce((s, l) => s + l.importe, 0) * 100) / 100;
const line = (p, prefix) => p.renglones.find((l) => l.concepto.startsWith(prefix));

describe('buildPagadoDelMes — renglones por mes de origen', () => {
  test('pago completo: alquiler + servicios con su período, sin mora', () => {
    const t = tx('2026-11-08', 130000, [
      { type: 'AGUA', amount: 18000, description: 'Agua' },
      { type: 'RENTA', amount: 12000, description: 'Rentas' },
      { type: 'ALQUILER', amount: 100000 },
    ]);
    const r = record({ services: [svc('s1', 'AGUA', 18000, 'SERVICIO', 'Agua'), svc('s2', 'RENTA', 12000, 'IMPUESTO', 'Rentas')], transactions: [t] });
    const p = buildPagadoDelMes(r, [t], CONTRACT, MONTH_START);
    near(sumLines(p), 130000, 'renglones = cobrado');
    assert.equal(line(p, 'Agua').concepto, 'Agua (período Octubre 2026)');
    near(p.cobrado.alquiler, 100000, 'alquiler');
    near(p.cobrado.servicios, 30000, 'servicios');
  });

  test('saldo a favor aplicado: el renglón del concepto muestra el total y "Saldo a favor −X"', () => {
    const t = tx('2026-11-05', 80000, [{ type: 'A_FAVOR', amount: -20000 }, { type: 'ALQUILER', amount: 80000 }]);
    const r = record({ previousBalance: 20000, transactions: [t] });
    const p = buildPagadoDelMes(r, [t], CONTRACT, MONTH_START);
    near(line(p, 'Alquiler').importe, 100000, 'alquiler completo');
    near(line(p, 'Saldo a favor').importe, -20000, 'crédito en negativo');
    near(sumLines(p), 80000, 'renglones = efectivo');
    near(p.cobrado.alquiler, 100000, 'para honorarios cuenta el alquiler cubierto (efectivo + crédito)');
  });

  test('sobrepago: no entra en los renglones del mes; queda como saldo a favor generado', () => {
    const t = tx('2026-11-05', 150000, [{ type: 'ALQUILER', amount: 100000 }, { type: 'SOBREPAGO', amount: 50000 }]);
    const p = buildPagadoDelMes(record({ transactions: [t] }), [t], CONTRACT, MONTH_START);
    near(p.sobrepago, 50000, 'saldo a favor generado');
    near(sumLines(p), 100000, 'renglones = cobrado − sobrepago');
  });

  test('DESCUENTO: el alquiler se muestra bruto con la línea negativa; para honorarios resta', () => {
    const desc = svc('d1', 'DESC_COMERCIAL', 10000, 'DESCUENTO', 'Descuento comercial');
    const t = tx('2026-11-05', 90000, [{ type: 'DESC_COMERCIAL', amount: -10000 }, { type: 'ALQUILER', amount: 90000 }]);
    const p = buildPagadoDelMes(record({ services: [desc], transactions: [t] }), [t], CONTRACT, MONTH_START);
    near(line(p, 'Alquiler').importe, 100000, 'alquiler bruto');
    near(line(p, 'Descuento').importe, -10000, 'descuento');
    near(sumLines(p), 90000, 'renglones = efectivo');
    const h = calcHonorarios({ totalCobrado: 90000, cobrado: p.cobrado }, { honorariosPercent: 10 });
    near(h.baseHonorarios, 90000, 'DESCUENTO resta la base');
  });

  test('BONIFICACION: misma vista, pero para honorarios NO resta', () => {
    const bon = svc('b1', 'ENTREGA_LLAVES', 10000, 'BONIFICACION', 'Bonificación');
    const t = tx('2026-11-05', 90000, [{ type: 'ENTREGA_LLAVES', amount: -10000 }, { type: 'ALQUILER', amount: 90000 }]);
    const p = buildPagadoDelMes(record({ services: [bon], transactions: [t] }), [t], CONTRACT, MONTH_START);
    near(sumLines(p), 90000, 'renglones = efectivo');
    const h = calcHonorarios({ totalCobrado: 90000, cobrado: p.cobrado }, { honorariosPercent: 10 });
    near(h.baseHonorarios, 100000, 'BONIFICACION no resta la base');
  });

  test('el descuento se muestra una sola vez aunque el motor lo repita en cada recibo', () => {
    const desc = svc('d1', 'DESC', 10000, 'DESCUENTO', 'Descuento');
    const t1 = tx('2026-11-05', 50000, [{ type: 'DESC', amount: -10000 }, { type: 'ALQUILER', amount: 50000 }]);
    const t2 = tx('2026-11-20', 40000, [{ type: 'DESC', amount: -10000 }, { type: 'ALQUILER', amount: 40000 }]);
    const p = buildPagadoDelMes(record({ services: [desc], transactions: [t1, t2] }), [t1, t2], CONTRACT, MONTH_START);
    assert.equal(p.renglones.filter((l) => l.tipo === 'DESCUENTO').length, 1);
    near(sumLines(p), 90000, 'renglones = efectivo de los dos pagos');
  });

  test('pago de deuda: SERVICIOS_DEUDA se itemiza con el mismo orden que el motor (servicios → IVA)', () => {
    const debt = { id: 'd1', createdAt: new Date('2026-11-01T00:00:00'), appliedCredit: 0, status: 'PAID', punitoryStartDate: new Date(2026, 9, 1) };
    const t = tx('2026-11-10', 160000, [
      { type: 'SERVICIOS_DEUDA', amount: 51000 },
      { type: 'ALQUILER_DEUDA', amount: 100000 },
      { type: 'PUNITORIOS', amount: 9000, description: 'Punitorios por mora' },
    ]);
    const r = record({
      periodMonth: 10, includeIva: true, services: [svc('s1', 'AGUA', 20000), svc('s2', 'MUNI', 10000, 'IMPUESTO')],
      transactions: [t], debt,
    });
    const p = buildPagadoDelMes(r, [t], CONTRACT, MONTH_START);
    near(line(p, 'AGUA').importe, 20000, 'agua');
    near(line(p, 'MUNI').importe, 10000, 'municipalidad');
    near(line(p, 'IVA').importe, 21000, 'IVA');
    assert.match(line(p, 'Punitorios').concepto, /Punitorios \(\d+ días\)/);
    near(sumLines(p), 160000, 'renglones = cobrado');
  });

  test('pago de deuda con saldo a favor de la Deuda: el crédito se muestra una sola vez, en el primer pago', () => {
    const debt = { id: 'd1', createdAt: new Date('2026-11-01T00:00:00'), appliedCredit: 30000, status: 'PARTIAL' };
    const t1 = tx('2026-11-10', 40000, [{ type: 'A_FAVOR', amount: 0 }, { type: 'ALQUILER_DEUDA', amount: 40000 }]);
    const t2 = tx('2026-11-25', 30000, [{ type: 'ALQUILER_DEUDA', amount: 30000 }]);
    const r = record({ periodMonth: 10, transactions: [t1, t2], debt });
    const p = buildPagadoDelMes(r, [t1, t2], CONTRACT, MONTH_START);
    assert.equal(p.renglones.filter((l) => l.tipo === 'SALDO_A_FAVOR').length, 1);
    near(line(p, 'Saldo a favor').importe, -30000, 'crédito de la deuda');
    near(line(p, 'Alquiler').importe, 100000, 'alquiler completo');
    near(sumLines(p), 70000, 'renglones = efectivo');
  });

  test('pagos de meses anteriores no entran en el mes, pero cuentan para lo que faltaba', () => {
    const tOct = tx('2026-10-20', 60000, [{ type: 'ALQUILER', amount: 60000 }]);
    const tNov = tx('2026-11-03', 40000, [{ type: 'ALQUILER', amount: 40000 }]);
    const r = record({ periodMonth: 10, transactions: [tOct, tNov] });
    const p = buildPagadoDelMes(r, [tNov], CONTRACT, MONTH_START);
    near(sumLines(p), 40000, 'sólo lo pagado en noviembre');
    near(p.cobrado.alquiler, 40000, 'alquiler cobrado en noviembre');
  });

  test('mora condonada en el recibo: no cuenta como cobrada', () => {
    const t = tx('2026-11-15', 100000, [{ type: 'ALQUILER', amount: 100000 }], { punitoryForgiven: true });
    const p = buildPagadoDelMes(record({ transactions: [t] }), [t], CONTRACT, MONTH_START);
    near(p.cobrado.punitorios, 0, 'sin mora');
  });
});

describe('calcHonorarios', () => {
  const row = { totalCobrado: 112000, cobrado: { alquiler: 100000, bonificacion: 0, punitorios: 12000 }, serviciosDisponibles: [{ id: 'a', concepto: 'Agua (Noviembre)', importe: 8000 }] };
  test('los punitorios cobrados suman a la base', () => {
    near(calcHonorarios(row, { honorariosPercent: 5 }).baseHonorarios, 112000, 'base');
  });
  test('descuento manual resta aparte', () => {
    near(calcHonorarios(row, { honorariosPercent: 5, descuentoManual: 12000 }).baseHonorarios, 100000, 'base');
  });
  test('gastos a mi cargo se suman al total de honorarios', () => {
    const h = calcHonorarios(row, { honorariosPercent: 5, gastos: { serviceIds: ['a'], extras: [{ concepto: 'Plomero', importe: 2000 }] } });
    near(h.montoAlquiler, 5600, 'honorarios %');
    near(h.totalGastos, 10000, 'gastos');
    near(h.monto, 15600, 'total');
  });
  test('sin cobros en el mes: sin honorarios ni gastos', () => {
    assert.equal(calcHonorarios({ ...row, totalCobrado: 0 }, { honorariosPercent: 5, gastos: { serviceIds: ['a'] } }), null);
  });
});

describe('Totales y vista', () => {
  const rows = [
    {
      contractId: 'c1', periodo: { label: 'Noviembre 2026' }, propiedad: { direccion: 'A 1' }, inquilino: { nombre: 'X' },
      pagos: [{ fecha: new Date(2026, 10, 5), metodo: 'EFECTIVO', monto: 150000 }],
      porMes: [{ periodLabel: 'Noviembre 2026', renglones: [{ concepto: 'Alquiler', importe: 100000, tipo: 'ALQUILER' }] }],
      totalCobrado: 150000, saldoAFavorGenerado: 50000, cobrado: { alquiler: 100000, alquilerHonorarios: 100000, servicios: 0, iva: 0, punitorios: 0 },
      deudas: [], totalAdeudado: 0, sinCobros: false, honorariosCobrado: 5000,
    },
    {
      contractId: 'c2', periodo: { label: 'Noviembre 2026' }, propiedad: { direccion: 'B 2' }, inquilino: { nombre: 'Y' },
      pagos: [], porMes: [], totalCobrado: 0, saldoAFavorGenerado: 0, cobrado: { alquiler: 0, servicios: 0, iva: 0, punitorios: 0 },
      deudas: [{ periodLabel: 'Octubre 2026', renglones: [{ concepto: 'Alquiler', importe: 90000 }], debe: 90000 }],
      totalAdeudado: 90000, sinCobros: true, honorariosCobrado: 0,
    },
  ];

  test('el frontend calcula los mismos totales que el backend', async () => {
    const { computeGrandTotals } = await import(pathToFileURL(path.join(__dirname, '../../frontend/src/utils/reportTotals.js')).href);
    assert.deepEqual(computeGrandTotals(rows), computeGrandTotalsPorFecha(rows));
  });

  test('totales: cobrado, alquileres, saldo a favor generado y adeudado', () => {
    const t = computeGrandTotalsPorFecha(rows);
    assert.equal(t.grandTotal, 150000);
    assert.equal(t.grandAlquilerCobrado, 100000);
    assert.equal(t.grandSaldoAFavorGenerado, 50000);
    assert.equal(t.grandAdeudado, 90000);
    assert.deepEqual([t.conCobros, t.sinCobros, t.conDeuda], [1, 1, 1]);
  });

  test('vista: recuadro con meses → total → saldo a favor (sin la lista de pagos); deudas aunque no haya pagado', () => {
    const kinds = liquidacionDisplayLines(rows[0]).map((l) => l.kind);
    // Decisión del usuario (2026-12-04): la lista de pagos va abajo, en "Pagos registrados".
    assert.deepEqual(kinds, ['contrato', 'seccion', 'mes', 'renglon', 'total', 'nota']);
    const box = liquidacionBox(rows[0]);
    assert.equal(box.cobrado, 150000);
    assert.deepEqual(box.secciones.map((x) => x.titulo), ['Pagos de Noviembre 2026']);
    assert.ok(!JSON.stringify(box).includes('EFECTIVO'), 'el recuadro no lista los pagos');
    const k2 = liquidacionDisplayLines(rows[1]).map((l) => l.kind);
    assert.deepEqual(k2, ['contrato', 'sinCobros', 'seccion', 'mes', 'renglon', 'debe', 'total']);
  });
});

describe('mesLiquidacion: el pago adelantado va al mes que paga', () => {
  const { mesLiquidacion } = require('../src/services/liquidacionPorFecha');
  const en = (y, m, d) => new Date(y, m - 1, d, 12);
  test('adelanto: el 30/11 paga diciembre → diciembre', () => {
    assert.deepStrictEqual(mesLiquidacion(en(2026, 11, 30), 12, 2026), { month: 12, year: 2026 });
  });
  test('mismo mes → ese mes', () => {
    assert.deepStrictEqual(mesLiquidacion(en(2026, 12, 5), 12, 2026), { month: 12, year: 2026 });
  });
  test('atraso: el 15/11 paga octubre → noviembre', () => {
    assert.deepStrictEqual(mesLiquidacion(en(2026, 11, 15), 10, 2026), { month: 11, year: 2026 });
  });
  test('cruce de año: el 30/12/2026 paga enero 2027 → enero 2027; el 5/1/2027 paga diciembre → enero 2027', () => {
    assert.deepStrictEqual(mesLiquidacion(en(2026, 12, 30), 1, 2027), { month: 1, year: 2027 });
    assert.deepStrictEqual(mesLiquidacion(en(2027, 1, 5), 12, 2026), { month: 1, year: 2027 });
  });
});
