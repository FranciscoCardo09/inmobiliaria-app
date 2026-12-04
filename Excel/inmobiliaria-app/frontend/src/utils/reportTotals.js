/**
 * Totales generales de la Liquidación por fecha de pago.
 * Copia EXACTA de `computeGrandTotalsPorFecha` (backend/src/services/liquidacionPorFecha.js);
 * `backend/tests/grandTotalsParity.test.js` exige que den lo mismo.
 */
export const computeGrandTotals = (rows) => {
  const t = {
    grandTotal: 0, grandAlquilerCobrado: 0, grandServiciosCobrado: 0, grandIvaCobrado: 0,
    grandPunitoriosCobrado: 0, grandSaldoAFavorGenerado: 0, grandAdeudado: 0, grandHonorarios: 0,
    conCobros: 0, sinCobros: 0, conDeuda: 0,
  }
  for (const r of rows || []) {
    t.grandTotal += r.totalCobrado || 0
    t.grandAlquilerCobrado += r.cobrado?.alquilerHonorarios ?? r.cobrado?.alquiler ?? 0
    t.grandServiciosCobrado += r.cobrado?.servicios || 0
    t.grandIvaCobrado += r.cobrado?.iva || 0
    t.grandPunitoriosCobrado += r.cobrado?.punitorios || 0
    t.grandSaldoAFavorGenerado += r.saldoAFavorGenerado || 0
    t.grandAdeudado += r.totalAdeudado || 0
    t.grandHonorarios += r.honorariosCobrado || 0
    if (r.sinCobros) t.sinCobros += 1; else t.conCobros += 1
    if ((r.totalAdeudado || 0) > 0) t.conDeuda += 1
  }
  for (const k of Object.keys(t)) t[k] = Math.round(t[k] * 100) / 100
  return t
}
