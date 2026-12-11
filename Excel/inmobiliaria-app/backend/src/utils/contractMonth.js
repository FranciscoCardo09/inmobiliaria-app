// Mes de contrato (monthNumber) derivado del calendario.
//
// Única fuente para "Mes N" en recibos, reporte de Liquidación e historial.
// Usa la misma fórmula que la UI de Contratos (calculateCurrentContractMonth /
// getMonthNumber): startDate + startMonth. No se lee MonthlyRecord.monthNumber
// guardado para mostrar, porque puede quedar rancio cuando cambia el cronograma.
// Ver tests/contractMonthDisplay.test.js.

/**
 * Número de mes de contrato que corresponde a un período calendario.
 */
function getMonthNumber(contract, periodMonth, periodYear) {
  const startDate = new Date(contract.startDate);
  const startCalMonth = startDate.getMonth() + 1;
  const startCalYear = startDate.getFullYear();

  const totalMonthsDiff = (periodYear - startCalYear) * 12 + (periodMonth - startCalMonth);
  return contract.startMonth + totalMonthsDiff;
}

/**
 * Mes de contrato a mostrar para un MonthlyRecord (con `contract` incluido).
 * Si no hay contrato con fecha de inicio, cae al monthNumber guardado.
 */
function contractMonthOfRecord(record) {
  const c = record.contract;
  if (!c || !c.startDate || !c.startMonth) return record.monthNumber;
  return getMonthNumber(c, record.periodMonth, record.periodYear);
}

/**
 * startMonth a guardar a partir del "mes actual" declarado en el alta/edición.
 *
 * Un contrato que todavía no empezó no tiene meses transcurridos: los meses de
 * diferencia negativos NO se suman (antes daban startMonth = mesActual + meses
 * de adelanto: inicio 1-nov con mesActual 1 quedaba como "Mes 2", caso Micaela).
 */
function deriveStartMonth(startDate, userCurrentMonth, now = new Date()) {
  const start = new Date(startDate);
  const elapsedMonths = Math.max(
    0,
    (now.getFullYear() - start.getFullYear()) * 12 + (now.getMonth() - start.getMonth())
  );
  const cur = Number.isFinite(userCurrentMonth) && userCurrentMonth > 0 ? userCurrentMonth : 1;
  return Math.max(1, cur - elapsedMonths);
}

module.exports = { getMonthNumber, contractMonthOfRecord, deriveStartMonth };
