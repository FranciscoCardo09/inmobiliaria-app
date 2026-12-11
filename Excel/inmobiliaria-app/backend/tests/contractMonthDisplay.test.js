// Mes de contrato mostrado en recibo / Liquidación / historial.
//
// Bug (caso Micaela Cadaillon, contrato renovado): la UI de Contratos calcula el
// "mes actual" en vivo desde startDate/startMonth, pero recibo, reporte de
// Liquidación y número de recibo leían MonthlyRecord.monthNumber guardado. Ese
// valor queda rancio cuando el cronograma cambia (y en la copia de prod hay 83
// contratos con monthNumber distinto al que dan startDate/startMonth), así que
// el papel mostraba "Mes N" distinto del que ve el usuario en la UI.
//
// Fix: el mes de contrato mostrado sale de la misma fórmula que la UI
// (contract + periodMonth/periodYear), no del número guardado.
const test = require('node:test');
const assert = require('node:assert');
const { contractMonthOfRecord, getMonthNumber } = require('../src/utils/contractMonth');

// Contrato renovado: arranca el 15-nov-2026, startMonth 1 (como lo crea renewContract).
const renewedContract = {
  startDate: new Date('2026-11-15T12:00:00Z'),
  startMonth: 1,
  durationMonths: 24,
  rescindedAt: null,
};

test('renovado: el mes calendario siguiente al inicio es Mes 2 aunque el monthNumber guardado sea viejo', () => {
  // Registro de diciembre 2026 con monthNumber rancio (5, de un cronograma anterior).
  const record = { periodMonth: 12, periodYear: 2026, monthNumber: 5, contract: renewedContract };
  assert.strictEqual(contractMonthOfRecord(record), 2);
});

test('renovado: el primer mes (noviembre 2026) es Mes 1', () => {
  const record = { periodMonth: 11, periodYear: 2026, monthNumber: 1, contract: renewedContract };
  assert.strictEqual(contractMonthOfRecord(record), 1);
});

test('coincide con la UI: mismo número que getMonthNumber sobre el contrato vigente', () => {
  const record = { periodMonth: 2, periodYear: 2027, monthNumber: 99, contract: renewedContract };
  assert.strictEqual(contractMonthOfRecord(record), getMonthNumber(renewedContract, 2, 2027));
  assert.strictEqual(contractMonthOfRecord(record), 4);
});

test('sin contrato cargado: cae al monthNumber guardado (no rompe reportes viejos)', () => {
  const record = { periodMonth: 12, periodYear: 2026, monthNumber: 7, contract: null };
  assert.strictEqual(contractMonthOfRecord(record), 7);
});

test('contrato sin startDate: cae al monthNumber guardado', () => {
  const record = { periodMonth: 12, periodYear: 2026, monthNumber: 3, contract: { startMonth: 1 } };
  assert.strictEqual(contractMonthOfRecord(record), 3);
});

test('mes extra post-vencimiento: endMonth + 1 (misma fórmula que la generación)', () => {
  const c = { startDate: new Date('2025-01-15T12:00:00Z'), startMonth: 1, durationMonths: 12, rescindedAt: null };
  // Enero 2026 es el mes 13 = endMonth + 1
  const record = { periodMonth: 1, periodYear: 2026, monthNumber: 12, contract: c };
  assert.strictEqual(contractMonthOfRecord(record), 13);
});
