'use strict';
/**
 * El mes del PDF de Liquidación como ticket (usuario, 2026-12-16): total del mes − descuentos =
 * total a pagar → cobrado neto → falta pagar / a favor. Sólo presentación.
 * Run: node --test tests/liquidacionTicketPDF.test.js
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ticketDelMes } = require('../src/services/liquidacionTemplates');

const l = (concepto, importe, tipo) => ({ concepto, importe, tipo });
const mes = (renglones, extra = {}) => ({
  periodMonth: 12, periodYear: 2026, periodLabel: 'Diciembre 2026', mesContrato: 7, renglones,
  subtotal: renglones.reduce((s, x) => s + x.importe, 0), saldoAFavorGenerado: 0, ...extra,
});
const deuda = (renglones, extra = {}) => ({ ...mes(renglones), debe: renglones.reduce((s, x) => s + x.importe, 0), ...extra });
const fila = (porMes, deudas = []) => ({ periodo: { mes: 12, anio: 2026, label: 'Diciembre 2026' }, porMes, deudas });
const ticket = (...a) => {
  const t = ticketDelMes(fila(...a));
  assert.ok(Math.abs(t.aPagar - (t.cobrado - t.aFavor + t.despues + t.falta)) < 0.01, 'el ticket cierra');
  return t;
};

test('con descuento: total 50.000, a pagar 45.000, cobrado 45.000 → completo', () => {
  const t = ticket([mes([l('Alquiler', 50000, 'ALQUILER'), l('Descuento', -5000, 'DESCUENTO')])]);
  assert.deepEqual([t.total, t.aPagar, t.cobrado, t.falta, t.estado], [50000, 45000, 45000, 0, 'COMPLETO']);
});
test('parcial: lo pagado y lo que falta de un concepto van en un solo renglón', () => {
  const t = ticket(
    [mes([l('Alquiler (ajuste 6,72%)', 192000, 'ALQUILER'), l('Agua (período Noviembre 2026)', 5000, 'SERVICIO')])],
    [deuda([l('Alquiler (ajuste 6,72%)', 108000, 'ALQUILER'), l('Agua', 3000, 'SERVICIO'), l('Punitorios (6 días)', 3888, 'PUNITORIOS')])],
  );
  assert.deepEqual(t.cargos.map((x) => [x.concepto, x.importe]), [
    ['Alquiler Diciembre 2026 (Mes 7) (ajuste 6,72%)', 300000], ['Agua (período Noviembre 2026)', 8000], ['Punitorios (6 días)', 3888],
  ]);
  assert.deepEqual([t.cobrado, t.falta, t.estado], [197000, 114888, 'PARCIAL']);
});
test('servicios distintos (y cuotas distintas) no se juntan', () => {
  const t = ticket([mes([l('Cocina (cuota 1/3)', 10, 'SERVICIO'), l('Cocina (cuota 2/3)', 20, 'SERVICIO')])]);
  assert.equal(t.cargos.length, 2);
});
test('saldo a favor de un mes anterior: rebaja lo que hay que pagar', () => {
  const t = ticket([mes([l('Alquiler', 300000, 'ALQUILER'), l('Saldo a favor', -30000, 'SALDO_A_FAVOR')])]);
  assert.deepEqual([t.total, t.aPagar, t.cobrado, t.estado], [300000, 270000, 270000, 'COMPLETO']);
});
test('pagó de más: completo, y lo que sobra queda a favor', () => {
  const t = ticket([mes([l('Alquiler', 300000, 'ALQUILER')], { saldoAFavorGenerado: 20000 })]);
  assert.deepEqual([t.aPagar, t.cobrado, t.aFavor, t.estado], [300000, 320000, 20000, 'COMPLETO']);
});
test('sin pagar con descuento: alquiler entero y el descuento a la vista; falta = Debe', () => {
  const t = ticket([], [deuda([l('Alquiler', 295000, 'ALQUILER')], { alquilerMes: 300000, descuentos: [{ concepto: 'Descuento', importe: -5000 }] })]);
  assert.deepEqual([t.total, t.aPagar, t.cobrado, t.falta, t.estado], [300000, 295000, 0, 295000, 'SIN_PAGAR']);
});
test('sólo pagó meses viejos: no hay ticket del mes', () => {
  assert.equal(ticketDelMes(fila([mes([l('Alquiler', 1, 'ALQUILER')], { periodMonth: 11 })])), null);
});
test('mes viejo: pagó una parte y el resto en otro mes → parcial, con el total entero', () => {
  const t = ticket([mes([l('Alquiler', 140000, 'ALQUILER')], { despues: { renglones: [l('Alquiler', 250000, 'ALQUILER')], subtotal: 250000 } })]);
  assert.deepEqual([t.total, t.cobrado, t.despues, t.falta, t.estado], [390000, 140000, 250000, 0, 'PARCIAL']);
});
test('recibo viejo que no guardó la bonificación: se muestra igual; si no cierra, no se inventa', () => {
  const extra = { alquilerMes: 650000, descuentos: [{ concepto: 'Bonificación', importe: -325000 }] };
  const t = ticket([mes([l('Alquiler', 325000, 'ALQUILER')], extra)]);
  assert.deepEqual([t.total, t.aPagar, t.cobrado, t.estado], [650000, 325000, 325000, 'COMPLETO']);
  const u = ticket([mes([l('Alquiler', 340000, 'ALQUILER')], extra)]);
  assert.deepEqual([u.total, u.rebajas.length], [340000, 0]);
});
