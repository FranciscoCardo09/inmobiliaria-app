'use strict';

/**
 * Ninguna variable sin definir en el backend.
 *
 * JavaScript sólo falla al EJECUTAR la línea, así que un refactor que borra una
 * variable y olvida un uso pasa todos los tests que no recorren esa rama y
 * termina en un 500 en producción (caso Mariana Lopez, dic-2026: ver
 * contractCreate.test.js). ESLint lo detecta sin ejecutar nada.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { ESLint } = require('eslint');

const eslint = new ESLint({ cwd: path.join(__dirname, '..') });

test('src/ y scripts/ no usan variables sin definir', async () => {
  const results = await eslint.lintFiles(['src', 'scripts']);
  assert.ok(results.length > 50, 'ESLint tiene que haber revisado el backend');
  const problems = results.flatMap((r) => r.messages.map(
    (m) => `${path.relative(path.join(__dirname, '..'), r.filePath)}:${m.line} ${m.message}`
  ));
  assert.deepEqual(problems, []);
});

test('la regla está activa: detecta el bug original', async () => {
  const [r] = await eslint.lintText('const f = (a) => a + elapsedMonths; f(1);', {
    filePath: path.join(__dirname, '../src/ejemplo.js'),
  });
  assert.deepEqual(r.messages.map((m) => m.ruleId), ['no-undef']);
});
