// Encabezado del Historial de Pagos del mes (caso Azpeitia, 2026-12-23). Correr con: npm test
import test from 'node:test'
import assert from 'node:assert/strict'
import { totalPaid, findLiveRecord } from './recordHistory.js'

test('Abonado es la suma de los pagos listados y baja al anular', () => {
  const txs = [{ id: 'a', amount: 500000 }, { id: 'b', amount: 500000 }]
  assert.equal(totalPaid(txs), 1000000)
  assert.equal(totalPaid(txs.slice(0, 1)), 500000)
  assert.equal(totalPaid([]), 0)
  assert.equal(totalPaid(undefined), 0)
  assert.equal(totalPaid([{ amount: 0.1 }, { amount: 0.2 }]), 0.3)
})

test('usa el registro actual de la grilla, no la foto de cuando se abrió el modal', () => {
  const foto = { id: 'r1', totalHistorico: 100 }
  const vivo = { id: 'r1', totalHistorico: 250 }
  assert.equal(findLiveRecord([{ id: 'r0' }, vivo], foto), vivo)
})

test('si un filtro sacó el registro de la grilla devuelve null, nunca la foto vieja', () => {
  assert.equal(findLiveRecord([{ id: 'r0' }], { id: 'r1' }), null)
  assert.equal(findLiveRecord(undefined, { id: 'r1' }), null)
  assert.equal(findLiveRecord([{ id: 'r0' }], null), null)
})
