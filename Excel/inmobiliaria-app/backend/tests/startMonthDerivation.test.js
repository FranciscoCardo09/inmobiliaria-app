'use strict';

/**
 * startMonth derivado del "mes actual" declarado en el alta / edición.
 *
 * Bug (caso Micaela Sol Cadaillon, prod): contrato creado el 28-oct-2026 con inicio
 * 1-nov-2026 y "mes actual" 1 (valor por defecto del formulario). El cálculo viejo
 * `startMonth = mesActual − mesesTranscurridos` daba mesesTranscurridos = −1 (inicio
 * futuro), o sea startMonth = 2: noviembre quedaba como "Mes 2" en recibos, Liquidación
 * y UI. Un contrato que todavía no empezó no tiene meses transcurridos.
 *
 * Run: cd inmobiliaria-app/backend && node --test tests/startMonthDerivation.test.js
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { deriveStartMonth } = require('../src/utils/contractMonth');

// "Hoy" fijo: 28-oct-2026 (mediodía UTC, como el resto de fechas del app).
const TODAY = new Date('2026-10-28T12:00:00Z');

describe('deriveStartMonth', () => {
  test('caso Micaela: inicio 1-nov-2026 (futuro) con mes actual 1 → startMonth 1, no 2', () => {
    assert.equal(deriveStartMonth(new Date('2026-11-01T12:00:00Z'), 1, TODAY), 1);
  });

  test('inicio futuro varios meses: el mes actual declarado se respeta tal cual', () => {
    assert.equal(deriveStartMonth(new Date('2027-03-01T12:00:00Z'), 1, TODAY), 1);
    assert.equal(deriveStartMonth(new Date('2027-03-01T12:00:00Z'), 2, TODAY), 2);
  });

  test('inicio en el mes actual: sin cambios (mes actual = startMonth)', () => {
    assert.equal(deriveStartMonth(new Date('2026-10-01T12:00:00Z'), 1, TODAY), 1);
    assert.equal(deriveStartMonth(new Date('2026-10-01T12:00:00Z'), 3, TODAY), 3);
  });

  test('inicio pasado: mes actual − meses transcurridos (comportamiento previo intacto)', () => {
    // Inicio ago-2026, hoy oct-2026 (2 meses transcurridos), mes actual 4 → startMonth 2
    assert.equal(deriveStartMonth(new Date('2026-08-01T12:00:00Z'), 4, TODAY), 2);
    // Inicio ene-2026, mes actual 1, hoy oct → cae a 1 (no baja de 1)
    assert.equal(deriveStartMonth(new Date('2026-01-01T12:00:00Z'), 1, TODAY), 1);
  });

  test('mes actual nulo o inválido → 1', () => {
    assert.equal(deriveStartMonth(new Date('2026-11-01T12:00:00Z'), undefined, TODAY), 1);
    assert.equal(deriveStartMonth(new Date('2026-11-01T12:00:00Z'), 0, TODAY), 1);
  });

  test('barrido: inicio futuro nunca produce startMonth mayor al mes actual declarado', () => {
    for (let ahead = 1; ahead <= 36; ahead++) {
      const start = new Date(Date.UTC(2026, 9 + ahead, 1, 12));
      for (const cur of [1, 2, 3]) {
        assert.equal(deriveStartMonth(start, cur, TODAY), cur, `inicio +${ahead} meses, mes actual ${cur}`);
      }
    }
  });
});
