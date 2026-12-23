// Encabezado del Historial de Pagos de un mes (TransactionHistoryModal).

/** "Abonado": suma de los pagos listados, así el encabezado nunca contradice a la lista. */
export const totalPaid = (transactions) =>
  Math.round((transactions || []).reduce((sum, t) => sum + (t.amount || 0), 0) * 100) / 100

/**
 * Registro ACTUAL de la grilla. El modal se abre con una foto del registro que queda vieja al
 * anular un pago. Devuelve null si un filtro lo sacó de la grilla: mejor no mostrar el total que
 * mostrar uno viejo.
 */
export const findLiveRecord = (records, snapshot) =>
  (snapshot && (records || []).find((r) => r.id === snapshot.id)) || null
