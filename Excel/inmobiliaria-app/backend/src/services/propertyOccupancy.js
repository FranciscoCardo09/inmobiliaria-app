// Property Occupancy
// ¿La propiedad está libre para un contrato nuevo?
//
// Caso Rivarola (Av figueroa Alcorta 482 Dto1, dic-2026): el contrato venció
// el 31/08/2026, pero en la base seguía con `active: true`. `active` NO es "el
// contrato está vigente": solo pasa a false al renovar, o cuando el barrido
// cierra una renovación anticipada. Un contrato que vence y nadie renueva queda
// `active: true` para siempre (a propósito: así sigue mostrando su historial,
// su mes extra de servicios y sus deudas). Los chequeos de ocupación filtraban
// solo por `active: true` y por eso bloqueaban la propiedad para siempre. En
// producción había 19 propiedades trabadas así.
//
// Regla: un contrato existente bloquea a uno nuevo solo si es del mismo tipo,
// sigue `active`, no está rescindido (A-13) y su RANGO DE FECHAS SE SUPERPONE con
// el del contrato nuevo. Uno vencido antes del inicio del nuevo no ocupa nada.
//
// Este módulo no requiere prisma (recibe el client), así lo pueden usar el
// controller y contractSweepService sin un require circular.

/**
 * Fecha de vencimiento: startDate + durationMonths - 1 día. Es la misma
 * aritmética que contractService.computeEndDate.
 */
const contractEndDate = (c) => {
  const end = new Date(c.startDate);
  end.setMonth(end.getMonth() + c.durationMonths);
  end.setDate(end.getDate() - 1);
  return end;
};

// Compara por día calendario. Las fechas se guardan a mediodía UTC
// (parseLocalDate); algunas viejas están a medianoche UTC. Comparar timestamps
// mezclaría horas. Producción corre en UTC.
const dayKey = (d) => {
  const x = new Date(d);
  return x.getUTCFullYear() * 10000 + (x.getUTCMonth() + 1) * 100 + x.getUTCDate();
};

const isValidDate = (d) => d != null && !Number.isNaN(new Date(d).getTime());

/** Rangos cerrados [aStart, aEnd] y [bStart, bEnd], por día calendario. */
const rangesOverlap = (aStart, aEnd, bStart, bEnd) =>
  dayKey(aStart) <= dayKey(bEnd) && dayKey(bStart) <= dayKey(aEnd);

/**
 * ¿El contrato existente `c` ocupa algún día de [newStart, newEnd]?
 * Si sus fechas no son válidas (dato roto), se toma como que ocupa: es
 * mejor bloquear de más que permitir dos inquilinos a la vez.
 */
const contractOverlapsRange = (c, newStart, newEnd) => {
  if (!isValidDate(c.startDate) || !Number.isFinite(Number(c.durationMonths))) return true;
  return rangesOverlap(c.startDate, contractEndDate(c), newStart, newEnd);
};

/**
 * Devuelve el primer contrato que impide crear uno nuevo en la propiedad, o null.
 *
 * @param {object} client prisma (o el fake de los tests)
 * @param {object} opts
 * @param {string} opts.propertyId
 * @param {string} opts.contractType 'INQUILINO' | 'PROPIETARIO'
 * @param {Date}   opts.startDate inicio del contrato nuevo
 * @param {number} opts.durationMonths duración del contrato nuevo
 * @param {string} [opts.groupId]
 * @param {string} [opts.excludeId] contrato a ignorar (el que se renueva)
 * @param {object} [opts.extraWhere] filtros adicionales (p. ej. renewedAt: null)
 */
const findOverlappingContract = async (client, {
  propertyId, contractType, startDate, durationMonths, groupId, excludeId, extraWhere = {},
}) => {
  const where = {
    propertyId,
    contractType,
    active: true,
    rescindedAt: null,
    ...extraWhere,
  };
  if (groupId) where.groupId = groupId;
  if (excludeId) where.id = { not: excludeId };

  const candidates = await client.contract.findMany({
    where,
    select: {
      id: true,
      startDate: true,
      durationMonths: true,
      tenant: { select: { name: true } },
    },
  });

  const newStart = new Date(startDate);
  const newEnd = contractEndDate({ startDate: newStart, durationMonths: Number(durationMonths) });

  return candidates.find((c) => contractOverlapsRange(c, newStart, newEnd)) || null;
};

const fmt = (d) => {
  const x = new Date(d);
  const dd = String(x.getUTCDate()).padStart(2, '0');
  const mm = String(x.getUTCMonth() + 1).padStart(2, '0');
  return `${dd}/${mm}/${x.getUTCFullYear()}`;
};

/**
 * El mensaje dice QUÉ contrato bloquea y hasta cuándo, para que el usuario
 * no tenga que adivinar si "hay otro contrato que no está viendo".
 */
const occupancyConflictMessage = (c, contractType = 'INQUILINO') => {
  const typeLabel = contractType === 'PROPIETARIO' ? 'una obligación de propietario' : 'un contrato de inquilino';
  const who = c.tenant?.name ? ` de ${String(c.tenant.name).trim()}` : '';
  if (!isValidDate(c.startDate) || !Number.isFinite(Number(c.durationMonths))) {
    return `Esta propiedad ya tiene ${typeLabel}${who} vigente. Finalícelo primero.`;
  }
  return (
    `Esta propiedad ya tiene ${typeLabel}${who} vigente del ${fmt(c.startDate)} ` +
    `al ${fmt(contractEndDate(c))}. El contrato nuevo tiene que empezar después de esa fecha.`
  );
};

module.exports = {
  contractEndDate,
  rangesOverlap,
  contractOverlapsRange,
  findOverlappingContract,
  occupancyConflictMessage,
};
