'use strict';

/**
 * Regla 2026-12-21 (caso Yocsina 1615): el saldo a favor frena la mora recién desde la fecha del
 * pago que lo generó. La transferencia del 17/12 pagó la deuda de Noviembre y el sobrante
 * ($1.292.749) pagó Diciembre entero, sin recibo propio: Diciembre debe 17 días de mora sobre el
 * alquiler (1.100.000 × 0,6% × 17 = 112.200), que paga el mismo sobrante.
 *
 * Run: cd inmobiliaria-app/backend && node --test tests/creditoTardioMora.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const { computeLiveRecordPunitory, computeGrossRecordPunitory } = require('../src/utils/punitory');

const CONTRACT = { punitoryStartDay: 1, punitoryGraceDay: 10, punitoryPercent: 0.006 };
const DIC = {
  periodMonth: 12, periodYear: 2026, rentAmount: 1100000, servicesTotal: 39647, includeIva: false,
  amountPaid: 0, punitoryAmount: 0, punitoryDays: 0, previousBalance: 1292749, transactions: [],
};
const opts = { isFullyPaid: false, calculationDate: '2026-12-21', sumPunitoryConceptsFn: () => 0 };

test('crédito generado el 17/12 (después de la gracia): 17 días de mora, pagados con el sobrante', () => {
  const r = computeLiveRecordPunitory({ ...DIC, creditDate: new Date('2026-12-17T12:00:00Z') }, CONTRACT, [], opts);
  assert.strictEqual(r.creditPaidPunitory, 112200);
  assert.strictEqual(r.amount, 0, 'nada impago: el sobrante alcanza');
  assert.strictEqual(r.days, 17);
  const g = computeGrossRecordPunitory({ ...DIC, creditDate: new Date('2026-12-17T12:00:00Z') }, CONTRACT, [], opts);
  assert.strictEqual(g.amount, 112200, 'el bruto del mes incluye la mora pagada con crédito');
  // Saldo a favor que sigue a Enero: 1.292.749 − 1.139.647 − 112.200
  assert.strictEqual(Math.round((DIC.previousBalance - 1100000 - 39647 - g.amount) * 100) / 100, 40902);
});

test('crédito generado antes del vencimiento (5/12, dentro de la gracia): sin mora, como siempre', () => {
  const r = computeLiveRecordPunitory({ ...DIC, creditDate: new Date('2026-12-05T12:00:00Z') }, CONTRACT, [], opts);
  assert.strictEqual(r.amount, 0);
  assert.strictEqual(r.creditPaidPunitory, 0);
});

test('sin fecha del crédito: comportamiento de siempre (sin mora)', () => {
  const r = computeLiveRecordPunitory({ ...DIC }, CONTRACT, [], opts);
  assert.strictEqual(r.amount, 0);
  assert.strictEqual(r.creditPaidPunitory, 0);
});

test('meses anteriores a Diciembre 2026 no se recalculan solos (decisión del usuario)', () => {
  const r = computeLiveRecordPunitory({ ...DIC, periodMonth: 10, creditDate: new Date('2026-10-16T12:00:00Z') }, CONTRACT, [], opts);
  assert.strictEqual(r.creditPaidPunitory, 0);
  assert.strictEqual(r.amount, 0);
});

test('el sobrante no alcanza para la mora: lo que falta queda impago y sigue corriendo', () => {
  const justo = { ...DIC, previousBalance: 1139647 + 50000 };
  const r = computeLiveRecordPunitory({ ...justo, creditDate: new Date('2026-12-17T12:00:00Z') }, CONTRACT, [], opts);
  assert.strictEqual(r.creditPaidPunitory, 50000);
  assert.strictEqual(r.unpaidFrozenPunitory, 62200);
  assert.ok(r.amount > 62200, 'la mora impaga devenga desde el 17/12');
});

test('un mes con recibos propios sigue la regla de siempre', () => {
  const conRecibo = { ...DIC, transactions: [{ paymentDate: new Date('2026-12-18T12:00:00Z'), concepts: [] }], amountPaid: 1000 };
  const r = computeLiveRecordPunitory({ ...conRecibo, creditDate: new Date('2026-12-17T12:00:00Z') }, CONTRACT, [], opts);
  assert.strictEqual(r.creditPaidPunitory || 0, 0);
});

test('crédito tardío que cubre una parte: mora completa hasta ese día, después sólo sobre lo que falta', () => {
  const parcial = { ...DIC, servicesTotal: 0, previousBalance: 600000, creditDate: new Date('2026-12-17T12:00:00Z') };
  const r = computeLiveRecordPunitory(parcial, CONTRACT, [], opts);
  // 112.200 al 17/12 + 500.000 × 0,6% × 5 días (17 al 21, ambos inclusive)
  assert.strictEqual(r.amount, 127200);
  assert.strictEqual(r.creditPaidPunitory, 0);
});

test('no hay salto entre cubrir todo el alquiler y cubrirlo menos $300', () => {
  const at = (previousBalance) => computeLiveRecordPunitory(
    { ...DIC, servicesTotal: 0, previousBalance, creditDate: new Date('2026-12-17T12:00:00Z') }, CONTRACT, [], opts).amount;
  assert.ok(Math.abs(at(1100000) - at(1099700)) < 4000, `${at(1100000)} vs ${at(1099700)}`);
});

test('un crédito mínimo nunca encarece el mes respecto de no tener crédito', () => {
  const con = computeLiveRecordPunitory({ ...DIC, servicesTotal: 0, previousBalance: 50, creditDate: new Date('2026-12-17T12:00:00Z') }, CONTRACT, [], opts);
  const sin = computeLiveRecordPunitory({ ...DIC, servicesTotal: 0, previousBalance: 0 }, CONTRACT, [], opts);
  assert.strictEqual(con.amount, sin.amount);
});

test('la mora que pagó el crédito, guardada en el recibo, sigue en el bruto aunque haya varios pagos', () => {
  const tx = (amount, punitoryAmount, punitoryPaidByCredit) => ({
    amount, punitoryAmount, punitoryPaidByCredit, paymentDate: new Date('2026-12-21T12:00:00Z'), concepts: [{ type: 'PUNITORIOS', amount }],
  });
  const rec = { ...DIC, previousBalance: 1139647 + 50000, amountPaid: 62200, punitoryAmount: 32200, transactions: [tx(30000, 62200, 50000), tx(32200, 32200, null)] };
  const { sumPunitoryConcepts } = require('../src/utils/helpers');
  const g = computeGrossRecordPunitory(rec, CONTRACT, [], { ...opts, sumPunitoryConceptsFn: sumPunitoryConcepts });
  assert.strictEqual(g.amount, 112200);
  assert.strictEqual(g.unpaid, 0);
});
