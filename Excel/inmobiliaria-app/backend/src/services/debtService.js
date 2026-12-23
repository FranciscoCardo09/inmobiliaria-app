// Debt Service - Gestión de deudas con punitorios acumulados
const {
  calculatePunitoryV2, getHolidaysForYear, round2, computePunitoryBase, computeLiveRecordPunitory,
  storedCreditPaidPunitory, CREDITO_TARDIO_DESDE, diaLocal,
} = require('../utils/punitory');
const { previousRecordCreditDate } = require('./creditDate');
const { MONTH_NAMES } = require('../utils/constants');
const { sumPunitoryConcepts } = require('../utils/helpers');
// A-25: "hoy" del negocio en ART, TZ-inmune (ver dateUtils.js). El servidor
// corre sin TZ configurada (= UTC); usar `new Date()` crudo como "hoy" en un
// cálculo de punitorios cuenta un día de más entre las 21:00 y las 23:59 ART.
const { getTodayLocalString, getTodayLocalDate } = require('../utils/dateUtils');

const prisma = require('../lib/prisma');
const {
  findUnclosedOwingRecords, toVirtualDebt, ensureDebtsForUnclosedMonths,
} = require('./unclosedMonths');

/**
 * Expand a contractId to its full renewal chain (current + all renewedFrom ancestors).
 * Local helper to avoid a circular require with contractService.
 */
async function expandToChain(contractId) {
  const chain = [];
  let currentId = contractId;
  const visited = new Set();
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    chain.push(currentId);
    const c = await prisma.contract.findUnique({
      where: { id: currentId },
      select: { renewedFromContractId: true },
    });
    currentId = c?.renewedFromContractId || null;
  }
  return chain;
}

// Helper: parse a date string as local midnight (avoids UTC shift)
const parseLocalDate = (dateStr) => {
  if (!dateStr) return new Date();
  const s = String(dateStr).replace(/T.*/, '');
  const parts = s.split('-');
  if (parts.length === 3) {
    return new Date(parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2]));
  }
  return new Date(dateStr);
};



/**
 * Calcular imputación de pagos parciales: servicios primero, luego alquiler.
 * Retorna cuánto queda impago de alquiler.
 */
function calculateImputation(monthlyRecord, { transactions } = {}) {
  // P3 (auditoría 2026-12-04): con los recibos PREVIOS AL CIERRE a mano, lo impago de cada
  // concepto sale de sus conceptos reales (`computeCoverage`, la misma fuente que el cobro),
  // no de re-repartir el efectivo en otro orden. Antes el cobro iba servicios → alquiler → IVA
  // y esto servicios → IVA → alquiler: un mes con IVA pagado en parte nacía como Deuda de
  // ALQUILER (el recibo decía que el alquiler estaba pago) y un servicio cargado después del
  // pago se cobraba dos veces como alquiler.
  const viaConcepts = imputationFromConcepts(monthlyRecord, transactions);
  if (viaConcepts) return viaConcepts;
  const rentAmount = monthlyRecord.rentAmount || 0;
  const servicesTotal = monthlyRecord.servicesTotal || 0;
  const punitoryAmount = monthlyRecord.punitoryAmount || 0;
  const ivaAmount = monthlyRecord.ivaAmount || 0;
  const amountPaid = monthlyRecord.amountPaid || 0;

  // Imputar primero a servicios, luego a IVA, luego a alquiler, luego a punitorios.
  // IMPORTANTE: el saldo a favor del mes anterior (previousBalance) NO se imputa acá:
  // no debe reducir la base de los punitorios. Se aplica al TOTAL al final (appliedCredit).
  // Solo los pagos REALES (amountPaid) cubren conceptos para determinar lo impago.
  let remaining = amountPaid;

  // 1. Cubrir servicios
  const servicesCovered = Math.min(remaining, servicesTotal);
  remaining -= servicesCovered;

  // 2. Cubrir IVA
  const ivaCovered = Math.min(remaining, ivaAmount);
  remaining -= ivaCovered;

  // 3. Cubrir alquiler
  const rentCovered = Math.min(remaining, rentAmount);
  remaining -= rentCovered;

  // 4. Cubrir punitorios del record (si quedaron fondos)
  const punitoryCovered = Math.min(remaining, punitoryAmount);

  const unpaidRent = round2(rentAmount - rentCovered);
  const unpaidIva = round2(ivaAmount - ivaCovered);
  const unpaidPunitory = round2(punitoryAmount - punitoryCovered);
  const unpaidServices = round2((servicesTotal - servicesCovered) + unpaidIva); // servicios + IVA impagos

  return {
    servicesCovered,
    ivaCovered,
    rentCovered,
    punitoryCovered,
    unpaidRent,
    unpaidIva,
    unpaidServices,
    unpaidPunitory,
    totalOriginal: round2(rentAmount + servicesTotal + punitoryAmount + ivaAmount),
    totalUnpaid: round2(unpaidRent + unpaidPunitory + unpaidServices),
  };
}

/**
 * Imputación para una Deuda que YA EXISTE y cuya mora guardada (`accumulatedPunitory`) no se va
 * a recalcular acá (auto-ajuste de lectura, sync de servicios, recálculo con pagos propios).
 *
 * Los dos criterios (recibos reales vs. reparto del efectivo) dan el MISMO total; difieren sólo
 * en dónde cae la mora cobrada antes del cierre: en los recibos es mora pagada, en el reparto
 * viejo era plata que cubrió servicios. La mora guardada en la Deuda se calculó con uno de los
 * dos: mezclar el reparto de uno con la mora del otro cobraría esa mora dos veces (Yocsina
 * jul-2026: +$10.457). Por eso:
 *   - si los dos criterios coinciden en la mora (casi todas las deudas), se usan los recibos;
 *   - si no, el criterio que coincide con lo guardado; si ninguno coincide, el de siempre.
 */
function imputationForExistingDebt(record, transactions, debt) {
  const fromConcepts = calculateImputation(record, { transactions });
  const legacy = calculateImputation(record);
  if (Math.abs(fromConcepts.unpaidPunitory - legacy.unpaidPunitory) <= 0.5) return fromConcepts;
  const matchesStored = (imp) => Math.abs(imp.unpaidRent - (debt.unpaidRentAmount || 0)) <= 1
    && Math.abs(imp.unpaidServices - (debt.unpaidServicesAmount || 0)) <= 1;
  return matchesStored(fromConcepts) ? fromConcepts : legacy;
}

/**
 * Versión de `calculateImputation` que lee los recibos. Devuelve null (y se usa el reparto
 * del efectivo de siempre) si no hay recibos con conceptos o si los servicios cargados no
 * explican `servicesTotal` (objetos armados a mano, sin `services`).
 */
function imputationFromConcepts(monthlyRecord, transactions) {
  if (!Array.isArray(transactions) || !transactions.length) return null;
  if (!transactions.every((t) => Array.isArray(t.concepts))) return null;
  if (!Array.isArray(monthlyRecord.services)) return null;
  const { computeCoverage, DISCOUNT_CATS } = require('../utils/paymentCoverage');
  const svcNet = monthlyRecord.services.reduce((acc, sv) => (
    acc + (DISCOUNT_CATS.has(sv.conceptType?.category) ? -Math.abs(sv.amount || 0) : (sv.amount || 0))
  ), 0);
  if (Math.abs(svcNet - (monthlyRecord.servicesTotal || 0)) > 1) return null;
  if (monthlyRecord.services.some((sv) => !sv.conceptType?.name)) return null;

  const rentAmount = monthlyRecord.rentAmount || 0;
  const servicesTotal = monthlyRecord.servicesTotal || 0;
  const ivaAmount = monthlyRecord.ivaAmount || 0;
  const punitoryAmount = monthlyRecord.punitoryAmount || 0;
  const cov = computeCoverage(monthlyRecord, transactions, { iva: ivaAmount });
  const unpaidRent = round2(cov.remaining.rent);
  const unpaidIva = round2(cov.remaining.iva);
  const unpaidServicesOnly = round2(cov.remaining.servicesTotal);
  // Mora: la que cobraron los recibos, más la plata que sobró después de cubrir todo.
  const punitoryCovered = round2(Math.min(cov.paid.pun + cov.excessLeft, punitoryAmount));
  const unpaidPunitory = round2(punitoryAmount - punitoryCovered);
  const unpaidServices = round2(unpaidServicesOnly + unpaidIva);
  return {
    servicesCovered: round2(Math.max(servicesTotal, 0) - unpaidServicesOnly),
    ivaCovered: round2(ivaAmount - unpaidIva),
    rentCovered: round2(rentAmount - unpaidRent),
    punitoryCovered,
    unpaidRent,
    unpaidIva,
    unpaidServices,
    unpaidPunitory,
    totalOriginal: round2(rentAmount + servicesTotal + punitoryAmount + ivaAmount),
    totalUnpaid: round2(unpaidRent + unpaidPunitory + unpaidServices),
  };
}

/**
 * Neto de una deuda AL ANCLA: impago (alquiler + servicios) + mora congelada − saldo a favor
 * aplicado − pagos propios. Es la misma cuenta que usan `createDebtFromMonthlyRecord`,
 * `recalculateDebtFromMonthlyRecord` y `syncDebtServicesFromRecord` para decidir si la deuda
 * existe / quedó saldada (corte ≤ $1).
 *
 * Bug real (2026-10-20, caso Yocsina 1615, Julio 2026): una reparación dejó una deuda OPEN
 * con neto −$0,08; la mora en vivo corría sobre el alquiler completo ($524.348,70 en 95 días)
 * y, como era el período más viejo, no dejaba cobrar Agosto.
 */
const debtNetAtAnchor = (debt) => round2(
  (debt.unpaidRentAmount || 0) + (debt.unpaidServicesAmount || 0) + (debt.accumulatedPunitory || 0)
  - (debt.appliedCredit || 0) - (debt.amountPaid || 0)
);

/**
 * ¿La deuda está saldada al ancla? Sólo tiene sentido con algún pago (`hasPayment`, mismo
 * criterio que `calculateDebtPunitory`): ahí el ancla es la fecha de ese pago y
 * `accumulatedPunitory` es TODA la mora devengada hasta él, así que si el crédito y los pagos
 * cubren el neto no queda base sobre la cual correr mora. Sin ningún pago el ancla es el día 1
 * y la mora congelada está CONTENIDA en la mora en vivo: el neto con el congelado no dice nada,
 * y la regla vigente es que esa deuda sigue devengando aunque el crédito supere la base (caso
 * Ponce, `debtCreditExceedsBase.test.js`).
 *
 * Invariante: una deuda saldada al ancla no devenga mora en vivo, no bloquea el orden
 * cronológico y `syncDebtAppliedCreditFromRecord` la cierra como PAID.
 */
const isDebtSettledAtAnchor = (debt) => debtHasPayment(debt) && debtNetAtAnchor(debt) <= 1;

/**
 * ¿El saldo a favor tardío sigue cubriendo alquiler y servicios de esta Deuda? (regla confirmada
 * 2026-12-23, caso Airaldi: pasa a Deuda sólo la mora impaga y la mora corre sólo sobre ella).
 */
const creditCoversCharges = (debt) => !!debt.creditCoveredCharges
  && (debt.appliedCredit || 0) + (debt.amountPaid || 0)
    >= (debt.unpaidRentAmount || 0) + (debt.unpaidServicesAmount || 0) - 1;

/**
 * ¿Hubo algún pago? Decide si `accumulatedPunitory` se suma al tramo vivo (ancla = ese pago) o si
 * está contenido en él (ancla = día 1). El saldo a favor que cubrió los cargos cuenta como pago.
 */
function debtHasPayment(debt) {
  return (debt.amountPaid || 0) > 0 || (debt.previousRecordPayment || 0) > 0 || creditCoversCharges(debt);
}

/** Una Deuda que nació cubierta por el crédito y lo perdió vuelve a ser un mes impago normal. */
const creditLostReset = (debt) => (
  debt.creditCoveredCharges && !creditCoversCharges(debt) && !debtHasPayment(debt)
    ? { creditCoveredCharges: false, punitoryStartDate: new Date(debt.periodYear, debt.periodMonth - 1, 1) }
    : {}
);

/**
 * Ancla de un mes con saldo a favor tardío (`moraPorCreditoTardio`) al pasar a Deuda, o null.
 *  - Sin pagos y con los cargos cubiertos: mora bruta hasta el día en que entró el crédito, y ese
 *    día como ancla.
 *  - Con pagos: la mora que pagó el crédito (guardada en el recibo), que el congelado no incluye.
 */
const lateCreditAnchor = async (record, transactions, contract, db = prisma) => {
  if (transactions.length) {
    const stored = storedCreditPaidPunitory(transactions);
    return stored === null ? null : { paidByCredit: stored };
  }
  const credit = record.previousBalance || 0;
  const charges = (record.rentAmount || 0) + (record.servicesTotal || 0) + (record.ivaAmount || 0);
  if (credit <= 0 || credit < charges - 1) return null;
  if (record.periodYear * 12 + record.periodMonth < CREDITO_TARDIO_DESDE) return null;
  const creditDate = await previousRecordCreditDate(record, db);
  if (!creditDate) return null;
  const today = getTodayLocalString();
  const creditDay = diaLocal(creditDate);
  const live = computeLiveRecordPunitory(
    { ...record, transactions: [], amountPaid: 0, creditDate }, contract,
    await getHolidaysForYear(record.periodYear),
    { isFullyPaid: false, calculationDate: creditDay > today ? creditDay : today },
  );
  if (!live.creditoTardio) return null;
  return { punitory: round2(live.creditPaidPunitory + live.unpaidFrozenPunitory), startDate: creditDate };
};

/**
 * Crear deuda a partir de un MonthlyRecord impago/parcial.
 * Se llama durante el cierre mensual.
 */
/**
 * Borrador de la deuda que generaría el cierre de un mes, SIN escribir nada. Fuente única
 * para `createDebtFromMonthlyRecord` y `previewCloseMonth`: antes el preview usaba
 * `calculateImputation` sin el catch-up de mora de los meses sin pagos y anunciaba ~$2M menos
 * de lo que el cierre generaba (auditoría 2026-10-20).
 *
 * Las transacciones se ordenan por FECHA DE PAGO (después por carga): el ancla es el último
 * pago por fecha aunque se haya cargado antes que otro (antes se tomaba el último cargado).
 */
const computeDebtDraft = async (monthlyRecord, contract) => {
  const sortedTxs = [...(monthlyRecord.transactions || [])].sort(
    (x, y) => (new Date(x.paymentDate) - new Date(y.paymentDate)) || (new Date(x.createdAt || 0) - new Date(y.createdAt || 0)),
  );
  // `punitoryAmount` del mes es la mora ADEUDADA al momento del ÚLTIMO pago (ya neta de lo que
  // pagaron los anteriores), pero `calculateImputation` descuenta TODA la plata cobrada. Con dos
  // o más pagos, la mora que pagaron los anteriores se descontaba dos veces y la deuda nacía con
  // menos mora (auditoría 2026-10-20: $10.000 perdidos en la prueba). Se reconstruye el bruto:
  // adeudado al último pago + lo que los pagos anteriores imputaron a PUNITORIOS.
  const earlierPunitoryPaid = sortedTxs.length > 1
    ? sumPunitoryConcepts(sortedTxs.slice(0, -1))
    : 0;
  monthlyRecord = {
    ...monthlyRecord,
    transactions: sortedTxs,
    punitoryAmount: round2((monthlyRecord.punitoryAmount || 0) + earlierPunitoryPaid),
  };
  // CRITICAL: Calculate CURRENT accumulated punitorios at time of closing
  // The monthlyRecord.punitoryAmount is frozen from the last payment, but punitorios
  // continue to accumulate. We need to calculate the LIVE punitorios now.
  let currentPunitoryAmount = monthlyRecord.punitoryAmount || 0;

  // INVARIANTE del motor de deudas: `accumulatedPunitory` es el punitorio bruto devengado
  // HASTA EL ANCLA (`lastPaymentDate ?? punitoryStartDate`), y `calculateDebtPunitory` suma
  // el tramo vivo DESDE el ancla hasta la fecha de pago. `payDebt` lo respeta (guarda
  // `grossPunitoryToDate` y mueve `lastPaymentDate` al día del pago).
  //
  // Por eso el catch-up de abajo (punitorio devengado entre el último pago y el cierre) SOLO
  // puede aplicarse cuando el ancla es el día 1 del período, o sea cuando el mes no tuvo
  // ningún pago (ver `punitoryStartDate` más abajo). Con ancla = fecha del pago parcial,
  // sumarlo acá cobra ese tramo DOS VECES: una congelada en `accumulatedPunitory` y otra en
  // el tramo vivo — que además lo compone, porque `accumulatedPunitory` impago entra al
  // `compoundBase` de `calculateDebtPunitory`.
  //
  // Bug real (2026-08-14, caso Brunello Ana Carolina julio 2026): pago parcial el 23/07,
  // cierre el 31/07 → los 9 días 23→31 se cobraban duplicados y compuestos. Control Mensual,
  // el modal de pago de deuda y Liquidación mostraban $111.094 (Acumulados $43.605 +
  // Actuales 23d $67.490) en vez de los $83.721 reales (Acumulados $19.551 + Actuales 23d
  // $64.170). El bug quedó latente hasta el gate A-01, que empezó a sumar
  // `accumulatedPunitory` cuando `previousRecordPayment > 0` sin advertir que ese campo ya
  // traía el tramo solapado adentro.
  const anchorIsPayment = !!(monthlyRecord.transactions && monthlyRecord.transactions.length > 0);
  const lateCredit = await lateCreditAnchor(monthlyRecord, sortedTxs, contract);

  if (lateCredit) {
    currentPunitoryAmount = anchorIsPayment
      ? round2(currentPunitoryAmount + lateCredit.paidByCredit)
      : lateCredit.punitory;
  } else if (!anchorIsPayment && monthlyRecord.status !== 'COMPLETE' && !monthlyRecord.punitoryForgiven) {
    try {
      // Base ÚNICA de punitorios (A-03, utils/punitory.js#computePunitoryBase). La
      // bonificación (servicesTotal negativo) no la reduce (clamp a >=0), mismo criterio
      // que paymentTransactionService. En esta rama no hay transacciones, así que
      // amountPaid es 0 y la base queda en rent-only; el escenario "con pago parcial"
      // (base = saldo restante total, LOGICA.md §6) ya lo cubre calculateDebtPunitory
      // sobre el tramo vivo desde el ancla, sin duplicar.
      //
      // `appliedCredit` (2026-08-26, regla confirmada por el usuario): si el saldo a favor
      // arrastrado cubre el alquiler, NO se devengan punitorios. Antes este cálculo NO
      // pasaba el crédito y Control Mensual SÍ (`computeLiveRecordPunitory`), así que las
      // dos capas discrepaban: la pantalla mostraba $0 de mora y "le sobran $5.000",
      // mientras el cierre cobraba mora sobre el alquiler COMPLETO y armaba una deuda de
      // $8.200 por punitorios sobre plata que el crédito ya había cubierto.
      const amountPaid = monthlyRecord.amountPaid || 0;
      const servicesTotal = monthlyRecord.servicesTotal || 0;
      const ivaAmount = monthlyRecord.ivaAmount || 0;
      const unpaidRent = computePunitoryBase({
        rentAmount: monthlyRecord.rentAmount,
        servicesTotal,
        ivaAmount,
        amountPaid,
        appliedCredit: monthlyRecord.previousBalance || 0,
      });

      // Sin transacciones el tramo se cuenta desde el día 1 del período (mismo ancla que
      // `punitoryStartDate` más abajo y que `calculateDebtPunitory`).
      const lastPaymentDate = null;

      // Calculate until NOW (when closing the month).
      // A-25: usar el día ART correcto (string, TZ-inmune para calculatePunitoryV2),
      // no `new Date()` crudo del proceso (que corre en UTC en producción).
      const calculationDate = getTodayLocalString();
      const holidays = await getHolidaysForYear(monthlyRecord.periodYear);

      const liveResult = calculatePunitoryV2(
        calculationDate,
        monthlyRecord.periodMonth,
        monthlyRecord.periodYear,
        unpaidRent,
        contract.punitoryStartDay,
        contract.punitoryGraceDay,
        contract.punitoryPercent,
        holidays,
        lastPaymentDate
      );

      // ADD new punitorios accrued since day 1 of the period to the ALREADY accumulated ones
      currentPunitoryAmount = (monthlyRecord.punitoryAmount || 0) + liveResult.amount;
    } catch (error) {
      console.error('Error calculating live punitorios:', error);
      // Fallback to frozen value if calculation fails
    }
  }

  // Create a modified monthlyRecord with current punitorios for imputation calculation
  const recordWithCurrentPunitorios = {
    ...monthlyRecord,
    punitoryAmount: currentPunitoryAmount,
  };

  // Todos los recibos del mes son previos al cierre (la Deuda todavía no existe).
  const { unpaidRent, unpaidPunitory, unpaidServices, totalOriginal, totalUnpaid } = calculateImputation(
    recordWithCurrentPunitorios, { transactions: sortedTxs },
  );

  // Saldo a favor del mes anterior: se aplica al TOTAL (no a la base de punitorios).
  // unpaidRent/unpaidServices/unpaidPunitory ya están calculados con la base completa
  // (sin restar el crédito); acá descontamos el crédito del total adeudado.
  const appliedCredit = round2(Math.min(Math.max(monthlyRecord.previousBalance || 0, 0), totalUnpaid));
  const netUnpaid = round2(totalUnpaid - appliedCredit);

  return {
    monthlyRecord, unpaidRent, unpaidPunitory, unpaidServices, totalOriginal, totalUnpaid,
    appliedCredit, netUnpaid, anchorIsPayment, lateCredit,
  };
};

/**
 * Datos de la Deuda que genera el cierre de un mes, a partir de su borrador (`computeDebtDraft`).
 * Puro: lo usan `createDebtFromMonthlyRecord` (que lo persiste) y la Deuda VIRTUAL de los meses
 * terminados sin cerrar (`unclosedMonths.js`), que se muestra antes de cobrar sin escribir nada.
 * Una sola fuente → el número que se ve antes de cobrar es el de la Deuda que se crea al cobrar.
 *
 * @returns {object|null} null si no queda nada impago (≤ $1 por decimales)
 */
const buildDebtData = (draft, contract) => {
  const {
    monthlyRecord, unpaidRent, unpaidPunitory, unpaidServices, totalOriginal, appliedCredit,
    netUnpaid, anchorIsPayment, lateCredit,
  } = draft;

  // Si no queda nada impago (ni alquiler ni punitorios), o queda menos de $1 por decimales, no crear deuda
  if (netUnpaid <= 1) {
    return null;
  }

  // Fecha desde donde cuentan punitorios (ANCLA, ver el invariante arriba: el tramo vivo
  // de calculateDebtPunitory arranca acá, así que `accumulatedPunitory` no puede contener
  // nada devengado después de esta fecha).
  // Como la deuda se crea sin pagos (amountPaid=0), los punitorios comienzan
  // desde el día 1 del mes o desde el último pago del MonthlyRecord
  let punitoryStartDate;

  if (anchorIsPayment) {
    // Si hubo pagos parciales en el MonthlyRecord, punitorios desde el último pago
    const lastTx = monthlyRecord.transactions[monthlyRecord.transactions.length - 1];
    punitoryStartDate = new Date(lastTx.paymentDate);
  } else if (lateCredit) {
    // El saldo a favor cubrió los cargos: cuenta como pago, el día en que entró.
    punitoryStartDate = new Date(lateCredit.startDate);
  } else {
    // No hubo pagos: punitorios desde día 1 del mes del período
    punitoryStartDate = new Date(monthlyRecord.periodYear, monthlyRecord.periodMonth - 1, 1);
  }

  // IMPORTANTE: unpaidRent ya refleja los pagos aplicados del MonthlyRecord
  // Por lo tanto, la deuda se crea con amountPaid = 0 (sin pagos adicionales)
  // El pago del MonthlyRecord ya fue contabilizado al calcular unpaidRent
  const initialDebtPaid = 0;

  // Guardar cuánto se pagó del MonthlyRecord antes de crear la deuda (para información al usuario)
  const previousRecordPayment = monthlyRecord.amountPaid || 0;

  const initialStatus = 'OPEN'; // Siempre OPEN al crear, se actualizará cuando se pague

  const periodLabel = `${MONTH_NAMES[monthlyRecord.periodMonth]} ${monthlyRecord.periodYear}`;

  return {
    groupId: contract.groupId,
    contractId: contract.id,
    monthlyRecordId: monthlyRecord.id,
    periodLabel,
    periodMonth: monthlyRecord.periodMonth,
    periodYear: monthlyRecord.periodYear,
    originalAmount: totalOriginal,
    unpaidRentAmount: unpaidRent,
    unpaidServicesAmount: unpaidServices, // Servicios + IVA impagos
    previousRecordPayment, // Cuánto pagó antes de cerrar (para mostrar al usuario)
    appliedCredit, // Saldo a favor del mes anterior (se resta del total, no de la base de punitorios)
    accumulatedPunitory: unpaidPunitory, // Punitorios impagos del MonthlyRecord
    currentTotal: round2(unpaidRent + unpaidServices + unpaidPunitory - appliedCredit), // Total impago neto del crédito
    amountPaid: initialDebtPaid, // Siempre 0 al crear (pagos de la deuda)
    punitoryPercent: contract.punitoryPercent,
    punitoryStartDate,
    creditCoveredCharges: !!lateCredit,
    lastPaymentDate: null, // No hay pagos aún en la deuda
    status: initialStatus, // Siempre OPEN al crear
  };
};

const createDebtFromMonthlyRecord = async (rawRecord, contract) => {
  // Verificar que no exista deuda para este record
  const existing = await prisma.debt.findUnique({
    where: { monthlyRecordId: rawRecord.id },
  });
  if (existing) {
    return existing;
  }

  const data = buildDebtData(await computeDebtDraft(rawRecord, contract), contract);
  if (!data) return null;

  let debt;
  try {
    debt = await prisma.debt.create({
      data,
      include: {
        contract: {
          include: {
            tenant: { select: { id: true, name: true, dni: true } },
            property: { select: { id: true, address: true } },
          },
        },
      },
    });
  } catch (error) {
    // Dos escritores a la vez sobre el mismo mes (un cobro y el cierre, dos cobros): la
    // restricción única de `monthlyRecordId` deja pasar uno solo; el otro devuelve esa deuda.
    if (error.code !== 'P2002') throw error;
    return prisma.debt.findUnique({ where: { monthlyRecordId: rawRecord.id } });
  }

  return debt;
};

/**
 * Plata cobrada en el mes de la deuda ANTES de que la deuda existiera (los pagos del mes previos
 * al cierre). Es lo único que el auto-heal de `calculateDebtPunitory` puede imputar contra el
 * alquiler/servicios de una deuda sin pagos propios.
 *
 * NO sirve `monthlyRecord.amountPaid`: suma TODAS las transacciones del mes, incluidos los
 * espejos de los pagos de la propia deuda (`payDebt` crea uno por cada pago), y además es un
 * campo persistido que va un recálculo atrás. Bug real (caso Ponce, Octubre 2026, 27/11): se
 * cargó por error $1.048.400 en la deuda de Octubre y se anuló. Durante la anulación la deuda ya
 * tenía `amountPaid = 0` pero el mes todavía decía $1.048.400 pagados: el auto-heal concluía que
 * el alquiler estaba cubierto, la mora en vivo daba $0 y `syncDebtAppliedCreditFromRecord`
 * cerraba la deuda como saldada por crédito con crédito = sólo el alquiler. Se perdieron
 * $245.782,06 de mora y Noviembre heredó $256.490,04 a favor en vez de $10.707,98.
 *
 * Mismo criterio que `recalculateDebtFromMonthlyRecord`: previa al cierre = creada antes que la
 * deuda. Sin `createdAt` en la deuda (objetos armados a mano) se conserva el comportamiento viejo.
 */
const preClosePaid = async (db, debt, mr) => {
  if (!debt.createdAt) return mr.amountPaid || 0;
  const cutoff = new Date(debt.createdAt).getTime();
  if (Array.isArray(mr.transactions) && mr.transactions.every((t) => t.createdAt)) {
    return round2(mr.transactions
      .filter((t) => new Date(t.createdAt).getTime() < cutoff)
      .reduce((s, t) => s + (t.amount || 0), 0));
  }
  const agg = await db.paymentTransaction.aggregate({
    where: { monthlyRecordId: debt.monthlyRecordId, createdAt: { lt: new Date(cutoff) } },
    _sum: { amount: true },
  });
  return round2(agg._sum.amount || 0);
};

/**
 * Batch-load contracts and holidays needed by calculateDebtPunitory.
 * Call once before processing multiple debts to avoid N+1 queries.
 */
const preloadDebtDependencies = async (debts) => {
  const contractIds = [...new Set(debts.map(d => d.contractId))];
  const years = [...new Set(debts.map(d => d.periodYear))];
  const monthlyRecordIds = debts.filter(d => d.monthlyRecordId && d.amountPaid === 0).map(d => d.monthlyRecordId);

  const [contracts, monthlyRecords, ...holidayArrays] = await Promise.all([
    prisma.contract.findMany({
      where: { id: { in: contractIds } },
      select: { id: true, punitoryStartDay: true, punitoryGraceDay: true, punitoryPercent: true },
    }),
    monthlyRecordIds.length > 0 ? prisma.monthlyRecord.findMany({
      where: { id: { in: monthlyRecordIds } },
      select: {
        id: true, servicesTotal: true, ivaAmount: true, rentAmount: true, amountPaid: true, punitoryAmount: true, previousBalance: true,
        // `preClosePaid` separa los pagos previos al cierre de los espejos de pagos de deuda.
        transactions: { select: { amount: true, createdAt: true, punitoryForgiven: true, concepts: { select: { type: true, amount: true } } } },
        services: { select: { amount: true, conceptType: { select: { name: true, category: true } } } },
      },
    }) : Promise.resolve([]),
    ...years.map(year => getHolidaysForYear(year)),
  ]);

  const contractMap = new Map(contracts.map(c => [c.id, c]));
  const holidayMap = new Map(years.map((year, i) => [year, holidayArrays[i]]));
  const monthlyRecordMap = new Map(monthlyRecords.map(m => [m.id, m]));

  return { contractMap, holidayMap, monthlyRecordMap };
};

/**
 * Calcular punitorios acumulados para una deuda a una fecha dada.
 * Accepts optional pre-loaded contract and holidays to avoid DB queries (batch mode).
 * A-25: el default es el día ART correcto (string, TZ-inmune), no `new Date()` crudo.
 */
const calculateDebtPunitory = async (debt, paymentDate = getTodayLocalString(), preloaded = null, skipUpdate = false) => {
  // `preloaded.db`: cliente de la transacción del llamador. Sin esto, dentro de una
  // transacción (anular un pago, recálculo) se leía el MonthlyRecord con el cliente global y
  // se veía el `amountPaid` VIEJO: el total del mes quedaba mal grabado hasta el próximo
  // recálculo (auditoría 2026-10-20).
  const db = preloaded?.db || prisma;
  let accumulatedPunitory = debt.accumulatedPunitory || 0;

  // Para deudas donde los montos impagos pueden estar mal calculados (legacy o corruptos),
  // recalcular usando calculateImputation solo cuando no se hizo ningún pago a la deuda aún.
  let unpaidServicesAmount = debt.unpaidServicesAmount || 0;
  let unpaidRentAmount = debt.unpaidRentAmount || 0;
  if (debt.monthlyRecordId && debt.amountPaid === 0) {
    let mr = null;
    if (preloaded?.monthlyRecordMap) {
      mr = preloaded.monthlyRecordMap.get(debt.monthlyRecordId);
    }
    
    if (!mr) {
      mr = await db.monthlyRecord.findUnique({
        where: { id: debt.monthlyRecordId },
        select: {
          servicesTotal: true, ivaAmount: true, rentAmount: true, amountPaid: true, punitoryAmount: true, previousBalance: true,
          transactions: { select: { amount: true, createdAt: true, punitoryForgiven: true, concepts: { select: { type: true, amount: true } } } },
          services: { select: { amount: true, conceptType: { select: { name: true, category: true } } } },
        },
      });
    }
    
    if (mr) {
      // Mismos recibos previos al cierre que usó la creación de la Deuda (P3): si no, este
      // auto-ajuste "corregía" lo impago de vuelta al reparto del efectivo en cada lectura.
      const cutoffTs = debt.createdAt ? new Date(debt.createdAt).getTime() : Infinity;
      const preCloseTxs = Array.isArray(mr.transactions)
        ? mr.transactions.filter((t) => !t.createdAt || new Date(t.createdAt).getTime() < cutoffTs)
        : undefined;
      const imputation = imputationForExistingDebt(
        { ...mr, amountPaid: await preClosePaid(db, debt, mr) }, preCloseTxs, debt,
      );
      const correctUnpaidServices = imputation.unpaidServices;
      const correctUnpaidRent = imputation.unpaidRent;
      // Bug (2026-07-16): NO se usa imputation.unpaidPunitory para corregir
      // `accumulatedPunitory`. calculateImputation lo deriva de `mr.punitoryAmount`,
      // el punitorio CONGELADO DEL ÚLTIMO PAGO del MonthlyRecord (0 si nunca se
      // pagó) — no tiene ninguna noción del catch-up que
      // `createDebtFromMonthlyRecord` calculó y congeló en `accumulatedPunitory` al
      // crear la deuda (punitorio devengado entre el cierre del mes y el momento de
      // creación, vía calculatePunitoryV2). Antes este bloque igualaba
      // `accumulatedPunitory` a ese valor y lo persistía (con skipUpdate=false):
      // CUALQUIER lectura (GET /debts/:id, punitory-preview, e incluso el primer
      // payDebt/payDebtsBulk) sobre una deuda nunca pagada borraba ese catch-up
      // para siempre — plata real adeudada que desaparecía de currentTotal.
      // `accumulatedPunitory` solo debe cambiar en su creación o al pagar
      // (payDebt), nunca en este auto-heal de solo lectura.

      // GUARD anti-inflación fantasma. El techo son los cargos BRUTOS VIVOS del mes, NO el
      // total ya almacenado en la deuda.
      //
      // Comparar contra lo almacenado (como se hacía hasta 2026-08-27) convertía este
      // auto-heal en un RATCHET DE UNA SOLA VÍA: la corrección hacia abajo se persistía y
      // desde ahí ninguna corrección hacia arriba pasaba nunca más, porque el techo ya era el
      // valor corrompido. Bug real (caso Ciuro, mayo 2026): se cargó un DESCUENTO en un mes ya
      // cerrado en deuda —el exceso sobre los servicios se pliega dentro de `unpaidRent`, ver
      // `calculateImputation`—, se borró al darse cuenta de que iba a otro mes, y el alquiler
      // quedaba descontado PARA SIEMPRE: la deuda cobraba $80.000 de menos y el modal de pago
      // mostraba el alquiler rebajado.
      //
      // Los cargos brutos del mes sí son un invariante: la imputación no puede devolver más
      // que eso (`unpaidRent <= rentAmount` y `unpaidServices <= max(servicesTotal,0) + iva`).
      // Así que toda corrección legítima pasa —incluidas las que SUBEN, p. ej. al borrar un
      // descuento o al anularse un pago del mes— y sigue rechazada la inflación que viene de
      // una fuente corrupta: con un `amountPaid` negativo la imputación pide servicios muy por
      // encima de los facturados y eso queda por arriba del techo.
      //
      // `Math.max(servicesTotal, 0)`: con neto de servicios negativo el exceso ya está contado
      // dentro del alquiler y `unpaidServices` queda en 0, así que el techo tiene que ser el
      // alquiler completo. `accumulatedPunitory` entra sin corregir en los dos lados (no se
      // toca acá, ver el comentario de arriba).
      const grossCeiling = (mr.rentAmount || 0) + Math.max(mr.servicesTotal || 0, 0)
        + (mr.ivaAmount || 0) + accumulatedPunitory;
      const storedTotal = (debt.unpaidRentAmount || 0) + (debt.unpaidServicesAmount || 0) + accumulatedPunitory;
      const recomputedTotal = correctUnpaidRent + correctUnpaidServices + accumulatedPunitory;

      // Excepción para una deuda YA CERRADA (`PAID`: saldada o CONDONADA vía `forgiveDebt`,
      // que sólo marca el status y deja `currentTotal`/`unpaid*` como estaban): ahí el techo
      // sigue siendo el total ALMACENADO. Una LECTURA no puede aumentar lo que debe una deuda
      // cerrada — subirla requiere una acción explícita de escritura (mutar un servicio,
      // anular un pago), que tiene su propia regla de reapertura (decisión 2026-07-16).
      // Las correcciones hacia ABAJO siguen permitidas también para las PAID: era el
      // propósito original de este auto-heal (arreglar deudas legacy/corruptas a la baja).
      const ceiling = debt.status === 'PAID' ? storedTotal : grossCeiling;
      const wouldInflate = recomputedTotal > ceiling + 0.5; // tolerancia de redondeo

      const updateData = {};
      if (!wouldInflate) {
        if (correctUnpaidServices !== unpaidServicesAmount) {
          unpaidServicesAmount = correctUnpaidServices;
          updateData.unpaidServicesAmount = correctUnpaidServices;
        }
        if (correctUnpaidRent !== unpaidRentAmount) {
          unpaidRentAmount = correctUnpaidRent;
          updateData.unpaidRentAmount = correctUnpaidRent;
        }
      }

      if (Object.keys(updateData).length > 0) {
        // Enforce setting currentTotal correctly (neto del crédito y de los pagos, como todos los
        // demás escritores — antes lo ignoraba y un pago podía dejar grabado un total inflado).
        updateData.currentTotal = round2(Math.max(
          correctUnpaidRent + correctUnpaidServices + accumulatedPunitory
          - (debt.appliedCredit || 0) - (debt.amountPaid || 0), 0,
        ));

        // If everything is paid, we could close the debt, but we just set values.
        // The display will show $0.
        if (!skipUpdate) {
          await db.debt.update({ where: { id: debt.id }, data: updateData });
        }
      }
    }
  }
  const totalBase = round2(unpaidRentAmount + unpaidServicesAmount);
  // Con los cargos cubiertos por el saldo a favor tardío no queda base: sólo mora impaga.
  const debtNow = { ...debt, unpaidRentAmount, unpaidServicesAmount };
  const remainingBase = creditCoversCharges(debtNow) ? 0 : round2(Math.max(totalBase - debt.amountPaid, 0));

  // Deuda saldada al ancla (ver `isDebtSettledAtAnchor`): el crédito y los pagos ya cubren todo lo
  // adeudado, así que no queda base sobre la cual correr mora. Sin este corte, la rama
  // `hasPayment` devengaba sobre `remainingBase` —que no descuenta el crédito— y la mora
  // fantasma impedía, además, que `syncDebtAppliedCreditFromRecord` la cerrara.
  if (isDebtSettledAtAnchor({ ...debt, unpaidRentAmount, unpaidServicesAmount, accumulatedPunitory })) {
    return { days: 0, amount: 0, newPunitoryAmount: 0, accumulatedPunitory, unpaidAccumulatedPunitory: 0, grossPunitoryToDate: accumulatedPunitory, remainingDebt: 0, remainingServices: 0, remainingRent: 0, iva: 0, startDate: null, endDate: null };
  }

  // Regla de base para punitorios:
  //  - Si NUNCA hubo un pago (ni del MonthlyRecord original → previousRecordPayment,
  //    ni de la deuda → amountPaid): los punitorios van SOLO sobre el alquiler.
  //  - Si hubo algún pago: van sobre el saldo restante = (alquiler + servicios) - pagos.
  // (unpaidServicesAmount = servicios + IVA impagos; ya viene neto de descuentos.)
  const hasPayment = debtHasPayment(debtNow);
  const punitoryBase = hasPayment
    ? remainingBase
    : round2(Math.max(unpaidRentAmount - (debt.amountPaid || 0), 0));

  // Para display: cuánto queda de servicios vs alquiler (imputación servicios → alquiler)
  const servicePaid = Math.min(debt.amountPaid, unpaidServicesAmount);
  const remainingServicesGross = round2(unpaidServicesAmount - servicePaid);
  const remainingRent = round2(Math.max(unpaidRentAmount - Math.max(debt.amountPaid - unpaidServicesAmount, 0), 0));

  // IVA como línea aparte para el desglose (unpaidServicesAmount es "servicios + IVA"
  // en un solo campo, ver calculateImputation más arriba): se deriva del ivaAmount
  // original del MonthlyRecord que originó la deuda. Exacto si la deuda no tuvo pagos
  // parciales previos a su cierre; aproximado (proporcional a lo que quede de
  // "servicios") si los tuvo, ya que ese reparto no se guarda por separado. Antes esto
  // solo lo calculaba `previewBulkDebtPayment` para el pago en lote; vive acá para que
  // TODO consumidor de `calculateDebtPunitory` (modal de una deuda, GET /debts/:id,
  // preview individual, bulk) muestre el IVA separado y no mezclado con "servicios".
  let ivaOriginal = 0;
  if (debt.monthlyRecordId) {
    let mrForIva = preloaded?.monthlyRecordMap?.get(debt.monthlyRecordId);
    if (!mrForIva) {
      mrForIva = await db.monthlyRecord.findUnique({
        where: { id: debt.monthlyRecordId },
        select: { ivaAmount: true },
      });
    }
    ivaOriginal = mrForIva?.ivaAmount || 0;
  }
  const remainingIva = round2(Math.min(remainingServicesGross, ivaOriginal));
  const remainingServices = round2(remainingServicesGross - remainingIva);

  // Helper to get contract - from preloaded cache or DB
  const getContract = async () => {
    if (preloaded?.contractMap) {
      const c = preloaded.contractMap.get(debt.contractId);
      if (c) return c;
    }
    return db.contract.findUnique({
      where: { id: debt.contractId },
      select: { punitoryStartDay: true, punitoryGraceDay: true, punitoryPercent: true },
    });
  };

  // Helper to get holidays - from preloaded cache or DB
  const getHolidays = async () => {
    if (preloaded?.holidayMap) {
      const h = preloaded.holidayMap.get(debt.periodYear);
      if (h) return h;
    }
    return getHolidaysForYear(debt.periodYear);
  };

  const contract = await getContract();
  if (!contract) throw new Error('Contract not found for debt');
  const holidays = await getHolidays();

  if (remainingBase <= 0) {
    // Todo el alquiler+servicios pagado; pueden quedar punitorios acumulados impagos.
    // Mismo clamp del ancla que la rama de abajo: el tramo vivo nunca arranca antes de
    // `punitoryStartDate` (un pago fechado hacia atrás no puede re-devengar lo que
    // `accumulatedPunitory` ya cubre).
    const anchorStart = new Date(debt.punitoryStartDate);
    const rawLastPayment = debt.lastPaymentDate ? new Date(debt.lastPaymentDate) : anchorStart;
    const lastPaymentDate = rawLastPayment.getTime() < anchorStart.getTime() ? anchorStart : rawLastPayment;

    // Los punitorios nuevos se calculan SOBRE EL SALDO PENDIENTE REAL = punitorio impago
    // (acumulado − lo ya pagado a punitorios), NO sobre el acumulado total. Usar el total
    // cobraría punitorios sobre punitorios YA pagados (regla confirmada: "de cada saldo
    // pendiente hay que cobrar punitorios").
    // A-02: cuánto se pagó de punitorios = (efectivo + crédito aplicado) que excede la
    // base, no solo el efectivo — `payDebt` imputa el `appliedCredit` a la base ANTES que
    // el efectivo (regla Brunello), así que ignorarlo acá hacía "resucitar" como impago
    // efectivo que, según los conceptos reales del pago, ya había cubierto punitorios.
    const amountPaidToPunitory = round2(Math.max(0, (debt.amountPaid || 0) + (debt.appliedCredit || 0) - totalBase));
    const unpaidAccumulated = round2(Math.max(0, accumulatedPunitory - amountPaidToPunitory));

    const newPunitorios = calculatePunitoryV2(
      paymentDate,
      debt.periodMonth,
      debt.periodYear,
      unpaidAccumulated,
      contract.punitoryStartDay,
      contract.punitoryGraceDay,
      contract.punitoryPercent,
      holidays,
      lastPaymentDate
    );

    const totalPunitory = round2(accumulatedPunitory + newPunitorios.amount);
    const unpaidPunitory = round2(Math.max(0, totalPunitory - amountPaidToPunitory));

    if (unpaidPunitory <= 0) {
      return { days: 0, amount: 0, newPunitoryAmount: 0, accumulatedPunitory: 0, unpaidAccumulatedPunitory: 0, grossPunitoryToDate: totalPunitory, remainingDebt: 0, remainingServices: 0, remainingRent: 0, iva: 0, startDate: null, endDate: null };
    }

    return {
      days: newPunitorios.days,
      amount: unpaidPunitory,
      newPunitoryAmount: newPunitorios.amount,
      accumulatedPunitory,
      unpaidAccumulatedPunitory: 0,
      // Punitorio BRUTO total a la fecha (pagado + impago) = congelado previo + lo
      // devengado desde entonces. Distinto de `amount` (que acá es el NETO impago) y
      // de `newPunitoryAmount` (solo el incremento) — ver comentario en el llamador
      // `getOrCreateMonthlyRecords` (monthlyRecordService.js) sobre por qué mezclar
      // estos campos generó saldo a favor falso (caso Ponce Emilia Roxana, 2026-07-13).
      grossPunitoryToDate: totalPunitory,
      remainingDebt: 0,
      remainingServices: 0,
      remainingRent: 0,
      iva: 0,
      startDate: newPunitorios.fromDate,
      endDate: newPunitorios.toDate,
    };
  }

  // Hay saldo base pendiente: calcular punitorios sobre punitoryBase
  const punitoryStartDate = new Date(creditLostReset(debtNow).punitoryStartDate || debt.punitoryStartDate);
  let effectiveLastPaymentDate;

  if (debt.lastPaymentDate) {
    effectiveLastPaymentDate = new Date(debt.lastPaymentDate);
  } else {
    const firstOfMonth = new Date(debt.periodYear, debt.periodMonth - 1, 1);
    effectiveLastPaymentDate = punitoryStartDate.getTime() !== firstOfMonth.getTime()
      ? punitoryStartDate
      : null;
  }

  // CLAMP DEL ANCLA (2026-08-26): el tramo vivo tiene que arrancar donde TERMINA
  // `accumulatedPunitory`, y ése nunca es antes de `punitoryStartDate`. Nada valida la
  // fecha de un pago de deuda (`payDebtHandler` acepta cualquier `paymentDate`), así que
  // un pago fechado ANTES del ancla movía `lastPaymentDate` hacia atrás: el tramo entre la
  // fecha vieja y la nueva quedaba cubierto por `accumulatedPunitory` Y se volvía a devengar
  // en vivo. Verificado: sobre la deuda de julio de Brunello, un pago de $1 fechado el 10/07
  // (ancla 23/07) inflaba el punitorio de $117.200,72 a $153.470,48. En producción ya existe
  // un caso con esta forma (Etica S.A, Mayo 2026: pago 09/05 con ancla 14/05), inofensivo
  // sólo porque la deuda terminó saldada.
  if (effectiveLastPaymentDate && effectiveLastPaymentDate.getTime() < punitoryStartDate.getTime()) {
    effectiveLastPaymentDate = punitoryStartDate;
  }

  // Punitorios históricos impagos que no están cubiertos por el cálculo live.
  // Cuando NUNCA hubo pago (ni de la deuda ni del mes de origen, `hasPayment` false):
  //   liveAccumulatedPunitory ya cubre desde punitoryStartDate (día 1 del mes), por lo
  //   que accumulatedPunitory está contenido en él → no sumar.
  // Cuando SÍ hubo algún pago (`hasPayment`, A-01: incluye el pago parcial del MES antes
  //   del cierre, no solo pagos de la deuda en sí — antes este gate miraba solo
  //   `debt.amountPaid`, perdiendo los punitorios congelados de deudas nacidas de un mes
  //   con pago parcial): liveAccumulatedPunitory solo cuenta desde lastPaymentDate, y
  //   accumulatedPunitory acumulado hasta ese pago puede no haber sido pagado → sí sumar.
  // A-02: cuánto se pagó de punitorios = (efectivo + crédito aplicado) que excede la
  // base, no solo el efectivo — ver comentario equivalente más arriba (rama remainingBase<=0).
  const paidToPunitory = round2(Math.max((debt.amountPaid || 0) + (debt.appliedCredit || 0) - totalBase, 0));
  const unpaidAccumulatedPunitory = hasPayment
    ? round2(Math.max(accumulatedPunitory - paidToPunitory, 0))
    : 0;

  // INTERÉS COMPUESTO: una vez que hubo un pago, los punitorios corren sobre el saldo
  // restante TOTAL = (alquiler + servicios pendientes) + punitorios acumulados impagos.
  // Sin ningún pago todavía, la base es solo el alquiler (sin componer) — punitoryBase ya
  // lo refleja (rama hasPayment=false más arriba).
  const compoundBase = hasPayment
    ? round2(punitoryBase + unpaidAccumulatedPunitory)
    : punitoryBase;

  const result = calculatePunitoryV2(
    paymentDate,
    debt.periodMonth,
    debt.periodYear,
    compoundBase,  // sin pago → solo alquiler; con pago → saldo restante + punitorios impagos (compuesto)
    contract.punitoryStartDay,
    contract.punitoryGraceDay,
    contract.punitoryPercent,
    holidays,
    effectiveLastPaymentDate
  );

  return {
    days: result.days,
    amount: result.amount,
    newPunitoryAmount: result.amount,
    accumulatedPunitory,
    unpaidAccumulatedPunitory,
    // Punitorio BRUTO total a la fecha (pagado + impago). Si nunca hubo pago,
    // `result.amount` YA es un recómputo completo desde el día 1 del período (no un
    // incremento) — sumarle `accumulatedPunitory` (congelado al cierre) lo duplicaría
    // (caso Airaldi). Si hubo pago, `result.amount` es el incremento desde
    // `lastPaymentDate`, así que sí se suma al congelado previo.
    grossPunitoryToDate: hasPayment ? round2(accumulatedPunitory + result.amount) : result.amount,
    // remainingDebt (para mostrar el total adeudado) va NETO del saldo a favor.
    // La base de punitorios usó `remainingBase` completo (sin el crédito) más arriba.
    //
    // Bug real (2026-07-14, caso "C21"): cuando appliedCredit (solo o junto con
    // amountPaid) SUPERA el totalBase (alquiler+servicios, BRUTO — no el neto de
    // amountPaid que es `remainingBase`), el sobrante debe seguir descontando de los
    // punitorios. `paidToPunitory` (arriba) ya mide ese sobrante bruto
    // (amountPaid+appliedCredit-totalBase) y lo neta contra `accumulatedPunitory`
    // (el pool CONGELADO) vía `unpaidAccumulatedPunitory`; lo que sobra DESPUÉS de
    // agotar ese pool congelado (`overflowBeyondAccumulated`) es lo que hay que
    // restarle acá al total EN VIVO — si en cambio se resta `appliedCredit` directo
    // de `remainingBase` (que YA está neto de amountPaid), se duplica el efecto del
    // efectivo cuando hay amountPaid>0 (regresión real: test A-02 pasaba 85000 en
    // efectivo + 20000 de crédito sobre una base de 100000 — sin cash de por medio el
    // crédito no sobra nada, pero restarlo de remainingBase daba -5000 igual).
    // Todo caller suma `remainingDebt + unpaidAccumulatedPunitory + amount` para el
    // total en vivo, así que restar acá el sobrante (dejando remainingDebt negativo
    // si hace falta) es matemáticamente equivalente a restarlo de los punitorios.
    // El pool de punitorios CONGELADO sólo puede absorber crédito si de verdad forma parte
    // del total en vivo — y eso pasa únicamente con `hasPayment`, que es cuando
    // `unpaidAccumulatedPunitory` deja de ser 0. Sin ningún pago, `result.amount` ya es el
    // bruto completo desde el día 1 (el congelado está CONTENIDO ahí, ver el comentario de
    // `grossPunitoryToDate`): descontarle al crédito la parte "absorbida" por un pool que no
    // se suma hacía desaparecer plata del inquilino. Caso real 2026-09-28: una deuda de
    // junio con $1.085.643,83 de saldo a favor mostraba $401.652,72 cuando debía
    // $255.128,80 — exactamente los $146.523,92 del congelado, cobrados dos veces.
    remainingDebt: round2(
      Math.max(remainingBase - (debt.appliedCredit || 0), 0)
      - Math.max(paidToPunitory - (hasPayment ? accumulatedPunitory : 0), 0),
    ),
    remainingServices,
    remainingRent,
    iva: remainingIva,
    startDate: result.fromDate,
    endDate: result.toDate,
  };
};

/**
 * Pagar una deuda (total o parcial).
 * Recalcula punitorios al momento del pago.
 *
 * `expectedTotal` (opcional): el total que vio el operador en el modal al cargar el pago. Si
 * el total real al cobrar difiere más de $1 (cambió la fecha, otro pago, un recálculo), se
 * rechaza con QUOTE_CHANGED y no se escribe nada. Caso Molina sep-2026: el operador cobró
 * $600.000 sobre una cotización de $599.980,17 y el desvío quedó como saldo a favor.
 */
const payDebt = async (debtId, amount, paymentDate, paymentMethod = 'EFECTIVO', observations = null, forgivePunitorios = false, expectedTotal = null) => {
  // Lectura previa SOLO para el chequeo de orden cronológico y el fail-fast (no usar
  // estos campos para ningún cálculo numérico: se releen frescos bajo el lock más abajo).
  const debtPre = await prisma.debt.findUnique({
    where: { id: debtId },
    select: { id: true, groupId: true, contractId: true, periodYear: true, periodMonth: true, periodLabel: true, status: true },
  });

  if (!debtPre) throw new Error('Deuda no encontrada');
  if (debtPre.status === 'PAID') throw new Error('Esta deuda ya está pagada');

  // Un mes anterior terminado sin Deuda que debe (ver `unclosedMonths.js`) se pasa a Deuda
  // ANTES del chequeo de orden: así bloquea como cualquier otra deuda.
  await ensureDebtsForContractChain(debtPre.groupId, debtPre.contractId);

  // ORDEN CRONOLÓGICO: solo se puede pagar el período impago más antiguo de la cadena
  // (mirando deudas abiertas + meses pendientes sin cerrar). Si esta deuda no es la
  // más antigua, bloquear y señalar qué debe pagarse primero.
  const unpaidPeriods = await getUnpaidPeriods(debtPre.groupId, debtPre.contractId);
  if (unpaidPeriods.length > 0) {
    const oldest = stripVirtual(unpaidPeriods[0]);
    const thisKey = debtPre.periodYear * 12 + debtPre.periodMonth;
    const oldestKey = oldest.periodYear * 12 + oldest.periodMonth;
    if (thisKey > oldestKey) {
      const error = new Error(`Debe pagar primero ${oldest.periodLabel} antes de ${debtPre.periodLabel || 'esta deuda'}.`);
      error.code = 'ORDER_BLOCK';
      error.blockingPeriod = oldest;
      throw error;
    }
  }

  const parsedAmount = parseFloat(amount);
  // Lazy require (evita circular con monthlyRecordService, que a su vez requiere debtService).
  const { recalculateMultipleRecords } = require('./monthlyRecordService');

  // C-04: todo el ciclo leer-fresco→calcular→escribir corre en UNA transacción, serializado
  // por el mismo advisory lock por contrato que usa el recálculo mensual. Esto es lo que
  // evita el lost-update: dos payDebt concurrentes sobre la MISMA deuda ya no pueden
  // computar `newAmountPaid` a partir de la misma lectura vieja (bug C-04 confirmado con
  // test de concurrencia antes de este fix: 2 pagos de $50.000 dejaban amountPaid=50.000
  // en vez de 100.000).
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext('${debtPre.contractId}'))`);

    // Releer la deuda YA bajo el lock: ningún otro payDebt/registerPayment sobre este
    // contrato puede estar a mitad de camino en este punto (o ya hizo commit, o todavía
    // no arrancó su sección crítica).
    const debt = await tx.debt.findUnique({
      where: { id: debtId },
      include: { payments: true },
    });

    // P5 (auditoría 2026-12-04, regla confirmada 2026-10-20): un pago con fecha ANTERIOR a otro
    // ya cargado de esta deuda se bloquea, igual que en el mes. Antes se aceptaba y movía
    // `lastPaymentDate` hacia atrás: el tramo de mora entre las dos fechas se volvía a devengar.
    if (debt && (debt.payments || []).length) {
      const newDay = String(paymentDate).slice(0, 10);
      const last = debt.payments.reduce((a, p) => (new Date(p.paymentDate) > new Date(a.paymentDate) ? p : a));
      const lastDay = new Date(last.paymentDate).toISOString().slice(0, 10);
      if (newDay < lastDay) {
        const [ly, lm, ld] = lastDay.split('-');
        throw Object.assign(new Error(
          `La fecha es anterior al último pago de esta deuda (${ld}/${lm}/${ly}). `
          + 'Anulá ese pago y cargalos en orden de fecha.'
        ), { code: 'PAYMENT_BLOCKED' });
      }
    }
    if (!debt) throw new Error('Deuda no encontrada');
    if (debt.status === 'PAID') throw new Error('Esta deuda ya está pagada');

    // Calcular punitorios al momento del pago (idéntico a antes, ahora sobre datos frescos)
    const { amount: punitoryAmount, days, remainingDebt: remainingBase, unpaidAccumulatedPunitory, grossPunitoryToDate } = await calculateDebtPunitory(debt, paymentDate, { db: tx });

    // Punitorio TOTAL adeudado al momento del pago = acumulado impago de pagos previos
    // (unpaidAccumulatedPunitory) + nuevo en vivo (punitoryAmount). Antes se usaba solo el
    // nuevo, por lo que un pago del total real dejaba sin imputar el acumulado y generaba
    // un saldo a favor falso (y el modal mostraba menos plata que el Control Mensual).
    const totalPunitoryOwed = forgivePunitorios ? 0 : round2((unpaidAccumulatedPunitory || 0) + punitoryAmount);
    const totalWithPunitory = remainingBase + totalPunitoryOwed;

    // Cotización bloqueada: mismo total que devuelve el preview (punitory-preview), sin escribir nada.
    if (expectedTotal !== null && expectedTotal !== undefined && Math.abs(round2(expectedTotal) - totalWithPunitory) > 1) {
      throw Object.assign(new Error(
        `El total cambió desde que cargaste el pago (ahora es $${round2(totalWithPunitory).toLocaleString('es-AR')}). Revisá el monto y volvé a cobrar.`
      ), { code: 'QUOTE_CHANGED', currentTotal: round2(totalWithPunitory) });
    }

    // Crear registro de pago
    const debtPayment = await tx.debtPayment.create({
      data: {
        debtId,
        paymentDate: parseLocalDate(paymentDate),
        amount: parsedAmount,
        punitoryAtPayment: totalPunitoryOwed,
        // Estado del ancla ANTES de que este pago la mueva (ver schema.prisma). Anular el
        // pago restaura exactamente esto; sin la foto había que re-devengar y el monto del
        // mes cambiaba solo por cargar y deshacer un pago.
        punitoryBefore: debt.accumulatedPunitory || 0,
        paymentMethod,
        observations,
      },
    });

    // Orden de imputación: servicios → alquiler → punitorios.
    // El saldo a favor aplicado (appliedCredit) cubre esos mismos conceptos ANTES que el
    // efectivo (misma convención que los pagos normales: créditos cubren servicios primero).
    // Sin esto, los targets de efectivo incluyen la parte ya cubierta por el crédito, la
    // porción de punitorios queda corta por ese monto (se va a SOBREPAGO) y el mes termina
    // con un falso saldo a favor igual al crédito (caso Brunello Mayo 2026).
    // Saldo a favor: si es el PRIMER pago de esta deuda (no hay pagos previos), dejar
    // constancia informativa en el recibo de que el total ya vino descontado del crédito
    // (síntoma reportado por el usuario: el recibo de deuda no mostraba el saldo a favor).
    // Concepto informativo con amount:0 — NO resta nada de nuevo del efectivo (el crédito
    // ya se descontó del total al calcular remainingDebt/totalToPay, ver calculateDebtPunitory
    // arriba), solo dice a dónde fue esa plata. En pagos 2°, 3°, etc. de la MISMA deuda se
    // omite (mismo patrón que "ya utilizado" en registerPayment, paymentTransactionService.js).
    const isFirstPaymentToDebt = (debt.amountPaid || 0) === 0 && (debt.payments?.length || 0) === 0;
    const credit = debt.appliedCredit || 0;
    const unpaidServicesNow = debt.unpaidServicesAmount || 0;
    const creditOnServices = Math.min(credit, unpaidServicesNow);
    const creditOnRent = Math.min(credit - creditOnServices, debt.unpaidRentAmount || 0);
    const creditOnPunitory = round2(credit - creditOnServices - creditOnRent);

    const cashServicesTarget = round2(unpaidServicesNow - creditOnServices);
    const cashRentTarget = round2(Math.max((debt.unpaidRentAmount || 0) - creditOnRent, 0));
    const servicePaidSoFar = Math.min(debt.amountPaid, cashServicesTarget);
    const remainingServicesBefore = cashServicesTarget - servicePaidSoFar;
    const rentPaidSoFar = Math.max(debt.amountPaid - cashServicesTarget, 0);
    const remainingRentBefore = Math.max(cashRentTarget - rentPaidSoFar, 0);

    const servicesPortion = round2(Math.min(remainingServicesBefore, parsedAmount));
    const afterServices = round2(parsedAmount - servicesPortion);
    const rentPortion = round2(Math.min(remainingRentBefore, afterServices));
    const afterRent = round2(Math.max(afterServices - rentPortion, 0));
    // Topear la porción de punitorios al punitorio REAL adeudado (neto de lo que cubra el
    // crédito). Lo que sobre es pago en exceso → saldo a favor del próximo mes (NO inflar
    // punitorios, porque eso inflaría el totalDue del MonthlyRecord en el recálculo y
    // anularía el saldo).
    const punitoryPortion = round2(Math.min(afterRent, Math.max(
      // Con los cargos cubiertos por el crédito, lo adeudado ya viene neto de la mora que pagó.
      totalPunitoryOwed - (creditCoversCharges(debt) ? 0 : creditOnPunitory), 0,
    )));
    const overpay = round2(Math.max(afterRent - punitoryPortion, 0));

    // Recibo numerado igual que un cobro de mes (EFECTIVO → número de la secuencia del grupo).
    // Antes los pagos de deuda nunca llevaban número y el recibo usaba un número armado por
    // posición que se repetía entre inquilinos (495 pagos compartían número; auditoría
    // 2026-10-20). Lazy require: paymentTransactionService importa este módulo.
    const { nextReceiptNumber } = require('./paymentTransactionService');
    const receiptNumber = paymentMethod === 'EFECTIVO' ? await nextReceiptNumber(tx, debt.groupId) : null;

    const transaction = await tx.paymentTransaction.create({
      data: {
        groupId: debt.groupId,
        monthlyRecordId: debt.monthlyRecordId,
        // Mediodía, como `registerPayment`: a medianoche (00:00 UTC en producción) el
        // Historial —que muestra en hora argentina— lo veía el día anterior.
        paymentDate: (() => { const d = parseLocalDate(paymentDate); d.setHours(12, 0, 0, 0); return d; })(),
        amount: parsedAmount,
        ...(receiptNumber ? { receiptGenerated: true, receiptNumber } : {}),
        paymentMethod,
        punitoryAmount: punitoryPortion,
        punitoryForgiven: forgivePunitorios,
        observations: observations || `Pago de deuda: ${debt.periodLabel || 'período anterior'}`,
        concepts: {
          create: [
            ...(isFirstPaymentToDebt && credit > 0 ? [{
              type: 'A_FAVOR',
              amount: 0,
              description: `Saldo a favor aplicado a esta deuda: $${round2(credit)} (ya descontado del total a pagar)`,
            }] : []),
            ...(servicesPortion > 0 ? [{ type: 'SERVICIOS_DEUDA', description: 'Pago deuda servicios', amount: servicesPortion }] : []),
            ...(rentPortion > 0 ? [{ type: 'ALQUILER_DEUDA', description: 'Pago deuda alquiler', amount: rentPortion }] : []),
            ...(punitoryPortion > 0 ? [{ type: 'PUNITORIOS', description: 'Punitorios por mora', amount: punitoryPortion }] : []),
            ...(overpay > 0.01 ? [{ type: 'SOBREPAGO', description: 'Pago en exceso (a favor próximo mes)', amount: overpay }] : []),
          ],
        },
      },
    });

    // Actualizar deuda
    const newAmountPaid = round2(debt.amountPaid + parsedAmount);
    // Bug real (2026-07-16, caso C06_none — 2 pagos parciales sobre la misma deuda):
    // antes se guardaba `totalPunitoryOwed` (lo que quedaba IMPAGO en ESTE pago puntual),
    // no el total bruto histórico. En un pago que saldó la deuda de una sola vez daba
    // igual (nada quedaba impago de antes), pero con 2+ pagos parciales cada uno
    // PISABA el acumulado del anterior con un número menor — el 2do pago de este caso
    // dejó accumulatedPunitory=100.180 en vez de 186.180 (perdiendo los 86.000 ya
    // cubiertos por el 1er pago), y la columna "Total" (que lee accumulatedPunitory de
    // una deuda PAID) mostraba $420.180 en vez de los $506.180 reales.
    // `grossPunitoryToDate` (calculateDebtPunitory) SÍ es el bruto acumulado correcto
    // en cualquier escenario, se haya pagado en uno o varios pagos.
    // Condonar perdona lo impago; la mora que ya pagó el saldo a favor queda (si no, volvería
    // como saldo a favor al mes siguiente).
    const alreadyPaidPunitory = creditCoversCharges(debt)
      ? round2(Math.max(credit + (debt.amountPaid || 0) - (debt.unpaidRentAmount || 0) - unpaidServicesNow, 0))
      : 0;
    const newAccumulatedPunitory = forgivePunitorios ? alreadyPaidPunitory : grossPunitoryToDate;
    // El saldo a favor (appliedCredit) reduce el TOTAL, no la base de punitorios.
    const newCurrentTotal = round2(debt.unpaidRentAmount + unpaidServicesNow + newAccumulatedPunitory - (debt.appliedCredit || 0) - newAmountPaid);

    let status = 'OPEN';
    let closedAt = null;

    // Usar newCurrentTotal para determinar si la deuda quedó saldada.
    // La tolerancia de $1 evita problemas de redondeo entre preview y pago.
    // El check anterior (parseFloat(amount) >= totalWithPunitory) solo comparaba
    // el pago actual vs el total, lo cual fallaba en pagos parciales acumulados.
    if (newCurrentTotal <= 1) {
      status = 'PAID';
      closedAt = new Date();
    } else if (newAmountPaid > 0) {
      status = 'PARTIAL';
    }

    const updatedDebt = await tx.debt.update({
      where: { id: debtId },
      data: {
        amountPaid: newAmountPaid,
        accumulatedPunitory: newAccumulatedPunitory,
        currentTotal: Math.max(newCurrentTotal, 0),
        lastPaymentDate: parseLocalDate(paymentDate),
        status,
        closedAt,
      },
      include: {
        contract: {
          include: {
            tenant: { select: { id: true, name: true, dni: true } },
            property: { select: { id: true, address: true } },
          },
        },
        payments: { orderBy: { createdAt: 'asc' } },
      },
    });

    // Recalcular el MonthlyRecord asociado INLINE, dentro de la MISMA transacción/lock
    // (en vez de encolar el recálculo async de siempre — evita que el resto de esta
    // sección crítica dependa de un worker fire-and-forget, A-14, que además ya
    // demostró correr en carrera consigo mismo si se dispara dos veces).
    if (debt.monthlyRecordId) {
      await recalculateMultipleRecords([debt.monthlyRecordId], tx, true);

      if (status === 'PAID') {
        // When debt is fully paid (including punitorios), the record must end COMPLETE.
        const updatedRecord = await tx.monthlyRecord.findUnique({ where: { id: debt.monthlyRecordId } });
        if (updatedRecord.status !== 'COMPLETE') {
          await tx.monthlyRecord.update({
            where: { id: debt.monthlyRecordId },
            data: {
              status: 'COMPLETE',
              isPaid: true,
              isCancelled: true,
              fullPaymentDate: parseLocalDate(paymentDate),
            },
          });
        }
      }
    }

    return { debt: updatedDebt, payment: debtPayment, transaction };
  }, { timeout: 15000 });
};

// Normaliza una fecha de pago a Date. Acepta "YYYY-MM-DD" (la fija al mediodía local
// para evitar corrimientos de zona) o un ISO completo / Date.
const toPaymentDate = (paymentDate) => {
  // A-25: sin fecha explícita, usar el día ART correcto (no `new Date()` crudo).
  if (!paymentDate) return getTodayLocalDate();
  if (typeof paymentDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(paymentDate)) {
    return new Date(paymentDate + 'T12:00:00');
  }
  return new Date(paymentDate);
};

/**
 * Cargar y validar un conjunto de deudas seleccionadas para pago múltiple.
 * Reglas: todas del mismo grupo, mismo contrato (o misma cadena de renovación),
 * ninguna pagada, y deben formar un prefijo contiguo de los períodos impagos
 * (empezar en el más antiguo, sin saltear meses) para no romper el orden cronológico.
 *
 * `pendingRecordIds`: meses terminados sin Deuda que deben (ver `unclosedMonths.js`). En el
 * preview (`materialize = false`) vuelven como Deudas VIRTUALES (`virtualDebts`, sin escribir);
 * en el cobro (`materialize = true`) se crean de verdad y se suman a `debts`.
 *
 * @returns {{ debts: object[], virtualDebts: object[], contractId: string, currentRecord }}
 *   deudas ordenadas más viejo→más nuevo
 */
const loadAndValidateBulkDebts = async (
  groupId, debtIds, currentRecordId = null, pendingRecordIds = [], { materialize = false } = {},
) => {
  debtIds = Array.isArray(debtIds) ? debtIds : [];
  pendingRecordIds = Array.isArray(pendingRecordIds) ? pendingRecordIds : [];
  if (debtIds.length === 0 && pendingRecordIds.length === 0) {
    throw new Error('Debe seleccionar al menos una deuda');
  }

  const debts = debtIds.length > 0
    ? await prisma.debt.findMany({
      where: { id: { in: debtIds } },
      include: { payments: true },
    })
    : [];

  if (debts.length !== debtIds.length) {
    throw new Error('Alguna de las deudas seleccionadas no existe');
  }
  if (debts.some((d) => d.groupId !== groupId)) {
    throw new Error('Alguna deuda no pertenece a este grupo');
  }
  if (debts.some((d) => d.status === 'PAID')) {
    throw new Error('Alguna de las deudas seleccionadas ya está pagada');
  }

  const pendingRecords = pendingRecordIds.length > 0
    ? await prisma.monthlyRecord.findMany({
      where: { id: { in: pendingRecordIds } },
      select: { id: true, groupId: true, contractId: true, periodMonth: true, periodYear: true },
    })
    : [];
  if (pendingRecords.length !== pendingRecordIds.length) {
    throw Object.assign(new Error('Alguno de los meses seleccionados no existe'), { code: 'PAYMENT_INPUT' });
  }
  if (pendingRecords.some((r) => r.groupId !== groupId)) {
    throw Object.assign(new Error('Algún mes no pertenece a este grupo'), { code: 'PAYMENT_INPUT' });
  }

  // Mismo contrato (admitiendo la cadena de renovación). La cadena se toma desde el período más
  // nuevo que se conoce (el mes actual si viene), porque `expandToChain` sólo sube a ancestros.
  let currentRecord = null;
  if (currentRecordId) {
    currentRecord = await prisma.monthlyRecord.findUnique({ where: { id: currentRecordId } });
    if (!currentRecord) throw new Error('El mes actual seleccionado no existe');
    if (currentRecord.groupId !== groupId) throw new Error('El mes actual no pertenece a este grupo');
  }
  // Antes se tomaba `debts[0]` en el orden que devolvía la base: si salía primero una deuda del
  // contrato VIEJO de una renovación, la del contrato nuevo quedaba "fuera de la cadena" y el
  // pago se rechazaba.
  const newest = [currentRecord, ...debts, ...pendingRecords]
    .filter(Boolean)
    .reduce((a, b) => (periodKey(b) > periodKey(a) ? b : a));
  const anchorContractId = newest.contractId;
  const chain = await expandToChain(anchorContractId);
  const chainSet = new Set(chain);
  if (debts.some((d) => !chainSet.has(d.contractId)) || pendingRecords.some((r) => !chainSet.has(r.contractId))) {
    throw new Error('El pago múltiple solo admite deudas de un mismo inquilino/contrato');
  }

  // Mes actual opcional (cola del waterfall): un MonthlyRecord todavía sin deuda,
  // que se paga con registerPayment en vez de payDebt. Solo él puede quedar con
  // saldo a favor (nunca una Debt).
  if (currentRecord) {
    if (!chainSet.has(currentRecord.contractId)) {
      throw new Error('El mes actual no pertenece al mismo inquilino/contrato que las deudas seleccionadas');
    }
    if (currentRecord.status === 'COMPLETE') {
      throw new Error('El mes actual ya está completamente pagado');
    }
  }

  // Meses sin cerrar: cada uno tiene que seguir siéndolo (o haber pasado ya a Deuda por otro
  // camino entre el preview y el cobro: en ese caso se usa esa Deuda).
  let virtualDebts = [];
  if (pendingRecordIds.length > 0) {
    const today = getTodayLocalString();
    if (materialize) {
      await ensureDebtsForUnclosedMonths({ groupId, contractIds: chain, today });
    }
    const unclosed = materialize ? [] : await findUnclosedOwingRecords({ groupId, contractIds: chain, today });
    const byRecord = new Map(unclosed.map((u) => [u.record.id, u]));
    const notVirtual = pendingRecordIds.filter((id) => !byRecord.has(id));
    const nowDebts = notVirtual.length > 0
      ? await prisma.debt.findMany({ where: { monthlyRecordId: { in: notVirtual } }, include: { payments: true } })
      : [];
    const debtByRecord = new Map(nowDebts.map((d) => [d.monthlyRecordId, d]));
    for (const id of pendingRecordIds) {
      if (byRecord.has(id)) { virtualDebts.push(toVirtualDebt(byRecord.get(id))); continue; }
      const d = debtByRecord.get(id);
      if (!d || d.status === 'PAID') {
        throw Object.assign(new Error('Alguno de los meses seleccionados ya no adeuda nada; actualizá la pantalla'), { code: 'PAYMENT_INPUT' });
      }
      if (!debts.some((x) => x.id === d.id)) debts.push(d);
    }
  }

  // Ordenar más viejo → más nuevo
  debts.sort((a, b) => (a.periodYear - b.periodYear) || (a.periodMonth - b.periodMonth));
  virtualDebts.sort((a, b) => (a.periodYear - b.periodYear) || (a.periodMonth - b.periodMonth));

  // Validar contigüidad: todo período impago hasta el último período incluido en el
  // pago (la deuda más nueva seleccionada, o el mes actual si se incluyó) debe estar
  // cubierto por la selección (si no, payDebt/registerPayment bloquearían por orden).
  const unpaidPeriods = await getUnpaidPeriods(groupId, anchorContractId);
  const selected = [...debts, ...virtualDebts];
  const selectedKeys = new Set(selected.map((d) => periodKey(d)));
  const cutoffKey = currentRecord
    ? periodKey({ periodMonth: currentRecord.periodMonth, periodYear: currentRecord.periodYear })
    : Math.max(...selected.map((d) => periodKey(d)));
  const missing = unpaidPeriods.find(
    (p) => periodKey(p) <= cutoffKey
      && !selectedKeys.has(periodKey(p))
      && p.monthlyRecordId !== currentRecordId
  );
  if (missing) {
    const error = new Error(`Debe incluir ${missing.periodLabel} en la selección (es un período impago anterior).`);
    error.code = 'ORDER_BLOCK';
    error.blockingPeriod = stripVirtual(missing);
    throw error;
  }

  return { debts, virtualDebts, contractId: anchorContractId, currentRecord };
};

/**
 * Preview del pago múltiple: total a pagar de cada deuda (y, opcionalmente, del mes
 * actual como último ítem) a la fecha elegida. El frontend usa estos totales para
 * repartir el monto en vivo (waterfall) y mostrar el desglose por mes.
 */
const previewBulkDebtPayment = async (groupId, debtIds, paymentDate, currentRecordId = null, pendingRecordIds = []) => {
  const { debts, virtualDebts, currentRecord } = await loadAndValidateBulkDebts(groupId, debtIds, currentRecordId, pendingRecordIds);
  const date = toPaymentDate(paymentDate);

  // Deudas reales y meses sin cerrar (Deuda virtual: mismo cálculo que tendrá al crearse al cobrar).
  const allDebts = [...debts, ...virtualDebts]
    .sort((a, b) => (a.periodYear - b.periodYear) || (a.periodMonth - b.periodMonth));

  const items = [];
  for (const debt of allDebts) {
    // remainingServices/iva ya vienen desglosados de calculateDebtPunitory (el IVA se
    // deriva ahí una sola vez desde el ivaAmount original del MonthlyRecord).
    const { amount, days, remainingDebt, remainingServices, remainingRent, iva, startDate, endDate, unpaidAccumulatedPunitory } =
      await calculateDebtPunitory(debt, date, null, true); // preview: sólo lectura
    // Punitorios totales impagos = acumulado impago (de pagos previos) + nuevo en vivo.
    // Sin sumar el acumulado el total quedaba por debajo del real (mismo bug que el preview individual).
    const totalPunitory = round2((unpaidAccumulatedPunitory || 0) + amount);
    items.push({
      type: 'DEBT',
      id: debt.id,
      pendingClose: !!debt.pendingClose,
      monthlyRecordId: debt.monthlyRecordId,
      periodLabel: debt.periodLabel,
      periodMonth: debt.periodMonth,
      periodYear: debt.periodYear,
      remainingRent: remainingRent || 0,
      remainingServices: remainingServices || 0,
      iva: iva || 0,
      punitory: totalPunitory,
      punitoryDays: days,
      totalToPay: round2(remainingDebt + totalPunitory),
      fromDate: startDate,
      toDate: endDate,
    });
  }

  if (currentRecord) {
    // Lazy require: paymentTransactionService requiere debtService a nivel de módulo
    // (canPayCurrentMonth), así que el require inverso debe ser diferido para evitar
    // un ciclo circular al cargar el módulo.
    const { calculatePunitoryPreview } = require('./paymentTransactionService');
    const preview = await calculatePunitoryPreview(currentRecord.id, paymentDate);
    const previousBalance = currentRecord.previousBalance || 0;
    const amountPaid = currentRecord.amountPaid || 0;
    // Misma fórmula canónica que PaymentRegistrationModal (totalDue = alquiler +
    // servicios + punitorio + iva − a favor anterior; remaining = totalDue − pagado).
    //
    // `servicesTotal` va SIN clampear, igual que el modal individual
    // (PaymentRegistrationModal) y que el `liveTotalDue` de la grilla. Hasta 2026-08-27 acá
    // había un `Math.max(..., 0)` que contradecía el comentario de arriba: cuando el
    // descuento del mes superaba a los servicios reales, el neto quedaba negativo y este
    // clamp lo descartaba, así que "Pagar varias" pedía MÁS que el modal individual y que la
    // columna TOTAL para el mismo mes (alquiler 650.000 / LUZ 20.000 / DESCUENTO 100.000:
    // 650.000 acá contra 570.000 en las otras dos vistas). El descuento reduce el TOTAL a
    // pagar — lo que NO reduce es la base de punitorios, y de eso se ocupa
    // `computePunitoryBase`, que tiene su propio clamp.
    // `punitoryPaidSoFar`: mora ya pagada (efectivo o saldo a favor), incluida en pagos y crédito.
    const totalDue = round2(
      (currentRecord.rentAmount || 0) + (currentRecord.servicesTotal || 0)
      + (preview.amount || 0) + (preview.punitoryPaidSoFar || 0) + (currentRecord.ivaAmount || 0) - previousBalance
    );
    const totalToPay = Math.max(round2(totalDue - amountPaid), 0);
    items.push({
      type: 'RECORD',
      id: currentRecord.id,
      periodLabel: `${MONTH_NAMES[currentRecord.periodMonth]} ${currentRecord.periodYear} (mes actual)`,
      periodMonth: currentRecord.periodMonth,
      periodYear: currentRecord.periodYear,
      remainingRent: currentRecord.rentAmount || 0,
      // Neto real (puede ser negativo con descuento): así las líneas del desglose suman
      // `totalToPay`. Clampeado, el desglose no cerraba con el total.
      remainingServices: currentRecord.servicesTotal || 0,
      iva: currentRecord.ivaAmount || 0,
      punitory: preview.amount || 0,
      punitoryDays: preview.days || 0,
      punitoryPaidWithCredit: preview.punitoryPaidWithCredit || 0,
      previousBalance,
      totalToPay,
    });
  }

  const total = round2(items.reduce((s, it) => s + it.totalToPay, 0));
  return { debts: items, total };
};

/**
 * Pago múltiple de deudas (waterfall), opcionalmente con el mes actual como cola:
 * reparte un monto entre varias deudas del mismo contrato, de la más vieja a la más
 * nueva, reutilizando payDebt por cada una, y por último —si se pasó
 * currentRecordId— aplica el remanente al mes actual vía registerPayment.
 *
 * REGLA: una Debt (mes cerrado) NUNCA queda con saldo a favor — cada una se topea a
 * su total real. El excedente, si lo hay, es SIEMPRE del mes actual (único que puede
 * guardarlo como previousBalance del mes siguiente). Sin currentRecordId se mantiene
 * el comportamiento histórico (la última deuda absorbe el excedente como SOBREPAGO),
 * usado hoy por el pago múltiple de solo-deudas desde DebtList.
 */
const payDebtsBulk = async (
  groupId, debtIds, totalAmount, paymentDate, paymentMethod = 'EFECTIVO',
  observations = null, currentRecordId = null, forgivePunitorios = false, pendingRecordIds = []
) => {
  const amount = parseFloat(totalAmount);
  if (!amount || amount <= 0) throw new Error('Monto inválido');

  // `materialize`: los meses sin cerrar se pasan a Deuda acá y se cobran como cualquier deuda.
  const { debts, currentRecord } = await loadAndValidateBulkDebts(
    groupId, debtIds, currentRecordId, pendingRecordIds, { materialize: true },
  );
  const date = toPaymentDate(paymentDate);

  // Total a pagar de cada deuda a la fecha elegida (mismo cálculo que hará payDebt).
  // Incluye el punitorio acumulado impago de pagos previos (igual que el preview):
  // sin sumarlo, las deudas intermedias quedaban PARTIAL y el resto iba a SOBREPAGO.
  // Si se condona (forgivePunitorios), el tope de cada deuda NO debe incluir punitorio:
  // payDebt cobrará 0 de punitorio, así que un tope inflado con el punitorio real
  // dejaría alocar de más → esa diferencia entraría como SOBREPAGO dentro de la deuda
  // (el saldo a favor prohibido que este feature justamente evita).
  const totals = [];
  for (const debt of debts) {
    const { amount: punitory, remainingDebt, unpaidAccumulatedPunitory } = await calculateDebtPunitory(debt, date, null, true);
    const punitoryOwed = forgivePunitorios ? 0 : round2((unpaidAccumulatedPunitory || 0) + punitory);
    totals.push(round2(remainingDebt + punitoryOwed));
  }

  let remaining = amount;
  const results = [];
  const paidMonthlyRecordIds = [];
  // Para el recibo combinado: la transacción de ESTE cobro en cada mes. Con sólo el id del mes
  // el recibo salía con el total del período, no con lo cobrado ahora.
  const paidTransactions = [];
  for (let i = 0; i < debts.length; i++) {
    if (remaining <= 0) break;
    const debt = debts[i];
    const isLast = i === debts.length - 1;
    // Con mes actual de cola, TODAS las deudas se topean a su total real (el
    // excedente se reserva para el mes actual). Sin mes actual, se preserva el
    // comportamiento histórico: la última deuda alcanzada absorbe el excedente.
    let alloc = (isLast && !currentRecord) ? remaining : Math.min(remaining, totals[i]);
    alloc = round2(alloc);
    if (alloc <= 0) continue;

    const { debt: updatedDebt, transaction: debtTx } = await payDebt(debt.id, alloc, paymentDate, paymentMethod, observations, forgivePunitorios);
    results.push({
      debtId: debt.id,
      periodLabel: debt.periodLabel,
      allocated: alloc,
      status: updatedDebt.status,
    });
    paidMonthlyRecordIds.push(debt.monthlyRecordId);
    paidTransactions.push({ monthlyRecordId: debt.monthlyRecordId, transactionId: debtTx?.id || null });
    remaining = round2(remaining - alloc);
  }

  let recordResult = null;
  if (currentRecord && remaining > 0) {
    // Lazy require: ver nota de circularidad en previewBulkDebtPayment.
    const { registerPayment } = require('./paymentTransactionService');
    const { transaction } = await registerPayment(groupId, currentRecord.id, {
      paymentDate,
      amount: remaining,
      paymentMethod,
      forgivePunitorios,
      generateReceipt: false,
      observations,
    });
    recordResult = {
      monthlyRecordId: currentRecord.id,
      periodLabel: `${MONTH_NAMES[currentRecord.periodMonth]} ${currentRecord.periodYear}`,
      allocated: remaining,
      transactionId: transaction?.id || null,
    };
    paidMonthlyRecordIds.push(currentRecord.id);
    paidTransactions.push({ monthlyRecordId: currentRecord.id, transactionId: transaction?.id || null });
    remaining = 0;
  }

  return {
    results,
    recordResult,
    paidMonthlyRecordIds,
    paidTransactions,
    totalApplied: round2(amount - Math.max(remaining, 0)),
    remaining: Math.max(remaining, 0),
  };
};

/**
 * Obtener deudas abiertas (OPEN o PARTIAL) para un grupo.
 * Opcionalmente filtrar por contrato.
 */
/**
 * Helper to compute the single source of truth for an open debt's live values.
 * Returns the enriched debt object with `liveCurrentTotal` and related punitory properties.
 *
 * @param {object} debt - The original debt object
 * @param {string} calculationDate - The date to calculate punitorios against (usually today ART)
 * @param {object} preloaded - Preloaded dependencies (contracts, holidays)
 * @returns {Promise<object>} The enriched debt object
 */
const computeLiveDebtTotal = async (debt, calculationDate, preloaded = null) => {
  if (debt.status === 'PAID') {
    return {
      ...debt,
      liveCurrentTotal: 0,
      livePunitoryDays: 0,
      liveAccumulatedPunitory: 0,
      remainingDebt: 0,
      punitoryFromDate: null,
      punitoryToDate: null,
      unpaidAccumulatedPunitory: 0,
      remainingRent: 0,
      remainingServices: 0,
      iva: 0,
    };
  }

  const { amount: currentPunitory, days, remainingDebt, unpaidAccumulatedPunitory, startDate, endDate, remainingRent, remainingServices, iva } = await calculateDebtPunitory(debt, calculationDate, preloaded, true);
  return {
    ...debt,
    liveAccumulatedPunitory: currentPunitory,
    livePunitoryDays: days,
    // round2: es una suma de tres flotantes que va directo a pantalla y al modal de pago;
    // sin redondear salía con arrastre binario (269308.52999999997).
    liveCurrentTotal: round2(remainingDebt + (unpaidAccumulatedPunitory || 0) + currentPunitory),
    remainingDebt,
    unpaidAccumulatedPunitory: unpaidAccumulatedPunitory || 0,
    punitoryFromDate: startDate,
    punitoryToDate: endDate,
    // Desglose alquiler vs servicios (neto de IVA) vs IVA pendientes (para mostrar
    // "Deudas Acumuladas" con el mismo nivel de detalle que "Cobrado de deudas
    // anteriores", y para que el modal de pago muestre el IVA en su propia línea
    // en vez de mezclado con "servicios").
    remainingRent: remainingRent || 0,
    remainingServices: remainingServices || 0,
    iva: iva || 0,
  };
};

const getOpenDebts = async (groupId, contractId = null) => {
  const where = {
    groupId,
    status: { in: ['OPEN', 'PARTIAL'] },
  };
  if (contractId) {
    // Incluir deudas de toda la cadena de renovación (contratos anteriores que fueron renovados)
    const chain = await expandToChain(contractId);
    where.contractId = { in: chain };
  }

  const debts = await prisma.debt.findMany({
    where,
    include: {
      contract: {
        include: {
          tenant: { select: { id: true, name: true, dni: true } },
          property: { select: { id: true, address: true } },
        },
      },
      payments: { orderBy: { createdAt: 'asc' } },
    },
    orderBy: [{ periodYear: 'asc' }, { periodMonth: 'asc' }],
  });

  const inRange = await dropOutOfRangeDebts(debts);

  // Batch-load contracts and holidays for all debts (avoids N+1)
  const preloaded = inRange.length > 0 ? await preloadDebtDependencies(inRange) : null;

  return Promise.all(inRange.map(async (debt) => {
    return computeLiveDebtTotal(debt, getTodayLocalString(), preloaded);
  }));
};

/**
 * Obtener todas las deudas de un grupo con filtros opcionales.
 */
const getDebts = async (groupId, filters = {}) => {
  const where = { groupId };

  if (filters.status) where.status = filters.status;
  if (filters.contractId) {
    const chain = await expandToChain(filters.contractId);
    where.contractId = { in: chain };
  }

  const debts = await prisma.debt.findMany({
    where,
    include: {
      contract: {
        include: {
          tenant: { select: { id: true, name: true, dni: true } },
          property: { select: { id: true, address: true } },
        },
      },
      payments: { orderBy: { createdAt: 'asc' } },
    },
    orderBy: [{ periodYear: 'desc' }, { periodMonth: 'desc' }],
  });

  const inRange = await dropOutOfRangeDebts(debts);

  // Batch-load dependencies for non-PAID debts (avoids N+1)
  const openDebts = inRange.filter(d => d.status !== 'PAID');
  const preloaded = openDebts.length > 0 ? await preloadDebtDependencies(openDebts) : null;

  return Promise.all(inRange.map(async (debt) => {
    return computeLiveDebtTotal(debt, getTodayLocalString(), preloaded);
  }));
};

/**
 * Resumen de deudas para el dashboard.
 */
const getDebtsSummary = async (groupId) => {
  const openDebts = await getOpenDebts(groupId);

  const totalDebt = openDebts.reduce((sum, d) => sum + d.liveCurrentTotal, 0);
  const totalBase = openDebts.reduce((sum, d) => sum + d.remainingDebt, 0);
  const totalPunitory = openDebts.reduce((sum, d) => sum + d.liveAccumulatedPunitory, 0);

  // Contratos bloqueados (con deudas abiertas)
  const blockedContractIds = [...new Set(openDebts.map((d) => d.contractId))];

  return {
    openDebtsCount: openDebts.length,
    totalDebt: Math.round(totalDebt),
    totalBase: Math.round(totalBase),
    totalPunitory: Math.round(totalPunitory),
    blockedContracts: blockedContractIds.length,
  };
};

/**
 * Construir la lista de períodos impagos de toda la cadena de renovación de un
 * contrato, ordenada cronológicamente ascendente (más viejo primero).
 *
 * Combina DOS fuentes que de otro modo se evalúan por separado:
 *   1. Deudas (meses ya cerrados) con status OPEN/PARTIAL → siempre son obligaciones confirmadas.
 *   2. MonthlyRecords que el inquilino EMPEZÓ a pagar (status PARTIAL y amountPaid > 0),
 *      todavía NO cerrados, en rango del contrato y sin Debt asociada.
 *
 * IMPORTANTE: NO se cuentan los MonthlyRecord PENDING nunca tocados (amountPaid = 0).
 * El control mensual autogenera registros PENDING para casi todos los meses (incluso
 * futuros y anteriores al inicio real), que NO son obligaciones reales. Tomarlos como
 * período impago bloqueaba el pago del mes actual por meses fantasma (regresión).
 * También se descartan los registros fuera de rango (monthNumber inválido / corrupto).
 *
 * Devuelve: [{ type: 'DEBT'|'RECORD', id, monthlyRecordId, periodMonth, periodYear, periodLabel }]
 */
/**
 * ¿El mes (monthNumber / período) cae dentro del rango real del contrato?
 * Replica isContractInRangeForMonth de monthlyRecordService (require circular).
 */
const periodInContractRange = (c, record) => {
  if (!c) return false;
  if (record.monthNumber == null) return true; // sin dato → no descartar
  const endMonth = c.startMonth + c.durationMonths - 1;
  if (record.monthNumber < c.startMonth || record.monthNumber > endMonth) return false;
  if (c.rescindedAt) {
    const r = new Date(c.rescindedAt);
    // mes calendario del record vs mes de rescisión
    const recKey = record.periodYear * 12 + record.periodMonth;
    const rescKey = r.getFullYear() * 12 + (r.getMonth() + 1);
    if (recKey > rescKey) return false;
  }
  return true;
};

/**
 * Deudas abiertas de meses POSTERIORES a la rescisión (o fuera del rango del contrato): las
 * creó un cierre viejo, antes de la guarda A-10, sobre meses que el contrato no tenía. No se
 * muestran ni se cobran (decisión 2026-10-20; `scripts/repair-deudas-post-rescision.js` las
 * borra). Sumaban $4,98M en el dashboard sin aparecer en el Control Mensual.
 */
const dropOutOfRangeDebts = async (debts) => {
  if (debts.length === 0) return debts;
  const records = await prisma.monthlyRecord.findMany({
    where: { id: { in: debts.map((d) => d.monthlyRecordId) } },
    select: { id: true, contractId: true, monthNumber: true, periodMonth: true, periodYear: true },
  });
  const contracts = await prisma.contract.findMany({
    where: { id: { in: [...new Set(records.map((r) => r.contractId))] } },
    select: { id: true, startMonth: true, durationMonths: true, rescindedAt: true },
  });
  const recordById = new Map(records.map((r) => [r.id, r]));
  const contractById = new Map(contracts.map((c) => [c.id, c]));
  return debts.filter((d) => {
    if (d.status === 'PAID') return true;
    const r = recordById.get(d.monthlyRecordId);
    const c = r && contractById.get(r.contractId);
    // Sin datos para decidir, no se descarta (nunca esconder una deuda por falta de info).
    if (!r || !c || c.startMonth == null || c.durationMonths == null) return true;
    return periodInContractRange(c, r);
  });
};

const getUnpaidPeriods = async (groupId, contractId) => {
  const chain = await expandToChain(contractId);

  // Deudas abiertas de la cadena
  const openDebts = await prisma.debt.findMany({
    where: {
      groupId,
      contractId: { in: chain },
      status: { in: ['OPEN', 'PARTIAL'] },
    },
    select: {
      id: true, monthlyRecordId: true, periodMonth: true, periodYear: true,
      periodLabel: true, contractId: true,
      unpaidRentAmount: true, unpaidServicesAmount: true, accumulatedPunitory: true,
      appliedCredit: true, amountPaid: true, previousRecordPayment: true, creditCoveredCharges: true,
    },
    orderBy: [{ periodYear: 'asc' }, { periodMonth: 'asc' }],
  });

  const openDebtsInRange = await dropOutOfRangeDebts(openDebts);

  // monthlyRecordIds que ya tienen una deuda (cualquier estado) → excluir de records
  const allDebts = await prisma.debt.findMany({
    where: { groupId, contractId: { in: chain } },
    select: { monthlyRecordId: true },
  });
  const recordIdsWithDebt = new Set(allDebts.map((d) => d.monthlyRecordId));

  // Datos de contratos de la cadena para validar rango (evita registros corruptos/fuera de rango)
  const chainContracts = await prisma.contract.findMany({
    where: { id: { in: chain } },
    select: { id: true, startMonth: true, durationMonths: true, rescindedAt: true, startDate: true },
  });
  const contractMap = new Map(chainContracts.map((c) => [c.id, c]));

  const recordInRange = (record) => periodInContractRange(contractMap.get(record.contractId), record);

  // SOLO meses con pago parcial iniciado (obligación real en curso), no cerrados.
  const unpaidRecords = await prisma.monthlyRecord.findMany({
    where: {
      groupId,
      contractId: { in: chain },
      status: 'PARTIAL',
      amountPaid: { gt: 0 },
      isCancelled: false,
    },
    select: {
      id: true, periodMonth: true, periodYear: true, contractId: true, monthNumber: true,
    },
  });

  // Meses terminados sin Deuda que deben (ver `unclosedMonths.js`): se ven como la Deuda que
  // van a ser (virtual, sin escribir). Antes eran invisibles si no tenían pagos propios.
  const unclosed = await findUnclosedOwingRecords({ groupId, contractIds: chain, today: getTodayLocalString() });
  const unclosedIds = new Set(unclosed.map((u) => u.record.id));

  const periods = [];
  for (const u of unclosed) {
    periods.push({
      type: 'PENDING_DEBT',
      id: null,
      monthlyRecordId: u.record.id,
      periodMonth: u.record.periodMonth,
      periodYear: u.record.periodYear,
      periodLabel: u.data.periodLabel,
      virtualDebt: toVirtualDebt(u),
    });
  }
  for (const d of openDebtsInRange) {
    // Saldada al ancla (ver `isDebtSettledAtAnchor`): aunque algún escritor la haya dejado en
    // OPEN, no es una obligación y no puede bloquear el cobro de los meses siguientes.
    if (isDebtSettledAtAnchor(d)) continue;
    periods.push({
      type: 'DEBT',
      id: d.id,
      monthlyRecordId: d.monthlyRecordId,
      periodMonth: d.periodMonth,
      periodYear: d.periodYear,
      periodLabel: d.periodLabel,
    });
  }
  for (const r of unpaidRecords) {
    if (recordIdsWithDebt.has(r.id)) continue; // representado por su deuda
    if (unclosedIds.has(r.id)) continue; // representado por su deuda virtual
    if (!recordInRange(r)) continue; // fuera de rango / corrupto → ignorar
    periods.push({
      type: 'RECORD',
      id: r.id,
      monthlyRecordId: r.id,
      periodMonth: r.periodMonth,
      periodYear: r.periodYear,
      periodLabel: `${MONTH_NAMES[r.periodMonth]} ${r.periodYear}`,
    });
  }

  periods.sort((a, b) => (a.periodYear - b.periodYear) || (a.periodMonth - b.periodMonth));
  return periods;
};

/**
 * Pasa a Deuda los meses terminados sin Deuda que deben de la cadena de un contrato (ver
 * `unclosedMonths.js`). Punto de entrada para los cobros y los ganchos de mutación.
 */
const ensureDebtsForContractChain = async (groupId, contractId) => ensureDebtsForUnclosedMonths({
  groupId, contractIds: await expandToChain(contractId), today: getTodayLocalString(),
});

// Clave numérica comparable de un período (año*12 + mes)
const periodKey = (p) => (p.periodYear * 12 + p.periodMonth);

// Un período tal como sale por la API: sin la Deuda virtual interna.
const stripVirtual = ({ virtualDebt, ...period }) => period;

/**
 * Verificar si un período puede pagarse respetando el orden cronológico.
 *
 * Regla: solo el período impago MÁS ANTIGUO de la cadena (mirando deudas + meses
 * pendientes) puede pagarse. Debe quedar 100% saldado antes de habilitar el siguiente.
 *
 * @param {object|null} targetPeriod - { periodMonth, periodYear } del período que se
 *   intenta pagar. Si es null (llamada legacy a nivel contrato), se bloquea si hay
 *   cualquier deuda abierta (comportamiento histórico).
 */
const canPayCurrentMonth = async (groupId, contractId, targetPeriod = null) => {
  const periods = await getUnpaidPeriods(groupId, contractId);

  if (periods.length === 0) {
    return { canPay: true, debts: [], blockingPeriod: null, oldestUnpaid: null };
  }

  const oldest = stripVirtual(periods[0]);
  const openDebtPeriods = periods.filter((p) => p.type === 'DEBT');
  const pendingPeriods = periods.filter((p) => p.type === 'PENDING_DEBT');

  // Enriquecer las deudas abiertas con punitorios en vivo (para la UI). Compatible
  // con el shape previo: { id, periodLabel, periodMonth, periodYear, total, ... }
  // Los meses sin cerrar (PENDING_DEBT) van en la misma lista, con los totales de la Deuda que
  // van a ser: el modal de cobro y "Pagar varios" los muestran y los incluyen.
  let debtsWithPunitory = [];
  if (openDebtPeriods.length > 0 || pendingPeriods.length > 0) {
    const openDebts = openDebtPeriods.length > 0
      ? await prisma.debt.findMany({ where: { id: { in: openDebtPeriods.map((p) => p.id) } } })
      : [];
    const all = [...openDebts, ...pendingPeriods.map((p) => p.virtualDebt)];
    const preloaded = await preloadDebtDependencies(all);
    debtsWithPunitory = await Promise.all(all.map(async (debt) => {
      // A-25: día ART correcto (string, TZ-inmune), no `new Date()` crudo del proceso.
      const { amount: currentPunitory, remainingDebt, unpaidAccumulatedPunitory } = await calculateDebtPunitory(debt, getTodayLocalString(), preloaded, true);
      return {
        id: debt.id,
        type: debt.pendingClose ? 'PENDING_DEBT' : 'DEBT',
        pendingClose: !!debt.pendingClose,
        monthlyRecordId: debt.monthlyRecordId,
        periodLabel: debt.periodLabel,
        periodMonth: debt.periodMonth,
        periodYear: debt.periodYear,
        remainingDebt,
        punitory: currentPunitory,
        total: round2(remainingDebt + (unpaidAccumulatedPunitory || 0) + currentPunitory),
      };
    }));
    // Mismo orden cronológico que las deudas
    debtsWithPunitory.sort((a, b) => (a.periodYear - b.periodYear) || (a.periodMonth - b.periodMonth));
  }

  let canPay;
  if (targetPeriod && targetPeriod.periodMonth != null && targetPeriod.periodYear != null) {
    canPay = periodKey(targetPeriod) <= periodKey(oldest);
  } else {
    // Legacy: a nivel contrato, bloquear si hay alguna deuda abierta (o un mes sin cerrar)
    canPay = openDebtPeriods.length === 0 && pendingPeriods.length === 0;
  }

  if (canPay) {
    return { canPay: true, debts: debtsWithPunitory, blockingPeriod: null, oldestUnpaid: oldest };
  }

  return {
    canPay: false,
    debts: debtsWithPunitory,
    blockingPeriod: oldest,
    oldestUnpaid: oldest,
    message: `Debe pagar primero ${oldest.periodLabel} (el período impago más antiguo) antes de continuar.`,
  };
};

/**
 * Anular un pago de deuda (solo el último - LIFO).
 * Revierte cambios en la Debt y en el MonthlyRecord asociado.
 * @param {string} skipTransactionDeletion - Si es true, no intenta eliminar el PaymentTransaction (ya fue eliminado)
 * @param {object|null} tx - Transacción Prisma del llamador (deleteTransaction, C-05)
 * @param {string|null} excludeTransactionId - PaymentTransaction que el llamador va a borrar
 *   DESPUÉS de esta función: hay que ignorarla al reconstruir el ancla de punitorios.
 */
const cancelDebtPayment = async (debtId, paymentId, skipTransactionDeletion = false, tx = null, excludeTransactionId = null) => {
  // Camino standalone (pantalla de Deudas): corre en UNA transacción con el mismo lock por
  // contrato que el cobro. Antes no tomaba lock ni transacción: anular a la vez que otro
  // pago sobre la misma deuda dejaba `debt.amountPaid` pisado (auditoría 2026-10-20, 6 de 6
  // intentos), y el recálculo del mes corría aparte y podía quedar a medias.
  if (!tx) {
    const pre = await prisma.debt.findUnique({ where: { id: debtId }, select: { contractId: true } });
    if (!pre) throw new Error('Deuda no encontrada');
    return prisma.$transaction(async (t) => {
      await t.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext('${pre.contractId}'))`);
      return cancelDebtPayment(debtId, paymentId, skipTransactionDeletion, t, excludeTransactionId);
    }, { timeout: 30000 });
  }

  // Cuando deleteTransaction (C-05) llama con skipTransactionDeletion=true, pasa su propia
  // `tx` (transacción con advisory lock) para que revertir la Debt/DebtPayment y borrar la
  // PaymentTransaction ocurran atómicamente. El endpoint standalone de anular pago (sin
  // `tx`) sigue usando el cliente normal, sin cambios de comportamiento.
  const db = tx || prisma;

  const debt = await db.debt.findUnique({
    where: { id: debtId },
    include: { payments: { orderBy: { createdAt: 'asc' } } },
  });

  if (!debt) throw new Error('Deuda no encontrada');

  // Buscar el pago a anular
  const payment = debt.payments.find((p) => p.id === paymentId);
  if (!payment) throw new Error('Pago no encontrado');

  // Validar que sea el ÚLTIMO pago (LIFO)
  const lastPayment = debt.payments[debt.payments.length - 1];
  if (payment.id !== lastPayment.id) {
    throw new Error('Solo se puede anular el último pago registrado. Anule pagos en orden inverso (LIFO).');
  }

  // Buscar y eliminar el PaymentTransaction vinculado (solo si no se skipea)
  if (!skipTransactionDeletion) {
    // El espejo es la PaymentTransaction posterior a la deuda con la misma fecha, monto y
    // medio; con dos iguales, la más nueva (LIFO). Antes tomaba la primera que coincidiera y
    // con dos pagos iguales el mismo día borraba la del otro pago.
    // Mismo DÍA (el espejo se guarda a mediodía y el DebtPayment a medianoche).
    const day = new Date(payment.paymentDate);
    const dayStart = new Date(day.getTime() - 14 * 3600 * 1000);
    const dayEnd = new Date(day.getTime() + 38 * 3600 * 1000);
    const transaction = await db.paymentTransaction.findFirst({
      where: {
        monthlyRecordId: debt.monthlyRecordId,
        paymentDate: { gte: dayStart, lt: dayEnd },
        amount: payment.amount,
        paymentMethod: payment.paymentMethod,
        createdAt: { gte: debt.createdAt },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (transaction) {
      // Los TransactionConcept se borran en cascada
      await db.paymentTransaction.delete({
        where: { id: transaction.id },
      });
    }
  }

  // Revertir cambios en Debt
  const newAmountPaid = Math.max(debt.amountPaid - payment.amount, 0);

  // Restaurar accumulatedPunitory del pago anterior (si existe).
  // Cada DebtPayment guarda punitoryAtPayment = punitorios totales calculados al momento de ese pago.
  // Al anular el último pago, el accumulatedPunitory debe volver al valor del pago previo.
  let newAccumulatedPunitory;
  if (payment.punitoryBefore !== null && payment.punitoryBefore !== undefined) {
    // Camino exacto: `payDebt` dejó la foto del ancla previa al pago. Anular es volver a
    // ESE valor, sin re-devengar nada. Cubre por igual el primer pago y los siguientes
    // (LIFO), y es lo único que garantiza que cargar y deshacer un pago deje el mes en el
    // mismo monto — el síntoma que reportó el usuario (Ponce, junio 2026: $415.832,45 se
    // convertía en $0 anulando desde el historial, o en $567.189,36 desde Deudas).
    newAccumulatedPunitory = round2(payment.punitoryBefore);
  } else if (debt.payments.length > 1) {
    const previousPayment = debt.payments[debt.payments.length - 2];
    // `punitoryAtPayment` guarda el punitorio ADEUDADO al momento de ese pago
    // (`totalPunitoryOwed` en payDebt), mientras que `accumulatedPunitory` guarda el BRUTO
    // (`grossPunitoryToDate`). Coinciden sólo mientras ningún pago haya llegado a imputar
    // plata a punitorios; a partir de ahí difieren en exactamente lo ya cobrado de
    // punitorios, y restaurar el adeudado dejaba la deuda POR DEBAJO de lo real (mismo
    // patrón que el caso Ponce: punitorio ya cobrado que desaparece del "Total").
    // Verificado: 3 pagos sobre la deuda de julio de Brunello, anular el tercero dejaba
    // $35.286,86 donde iban $59.836,82 — $24.549,96 perdidos.
    // Bruto al pago previo = adeudado en ese momento + lo que los pagos ANTERIORES a él ya
    // habían imputado a punitorios (todo lo que excede la base, misma fórmula que
    // `paidToPunitory` en calculateDebtPunitory).
    const totalBaseForRestore = round2((debt.unpaidRentAmount || 0) + (debt.unpaidServicesAmount || 0));
    const paidBeforePrevious = round2(newAmountPaid - (previousPayment.amount || 0));
    const paidToPunitoryBeforePrevious = round2(
      Math.max(paidBeforePrevious + (debt.appliedCredit || 0) - totalBaseForRestore, 0)
    );
    newAccumulatedPunitory = round2((previousPayment.punitoryAtPayment || 0) + paidToPunitoryBeforePrevious);
  } else {
    // Bug real (2026-07-16, "pago completo, borro el pago, queda como saldada"): no
    // hay pago previo al que volver, pero NO se puede poner 0 acá — eso borra el
    // punitorio devengado desde punitoryStartDate hasta ahora, que sigue siendo plata
    // real adeudada (mismo patrón que el catch-up de createDebtFromMonthlyRecord).
    // `computeLiveDebtTotal` compensa esto en la pantalla (recalcula todo en vivo
    // desde punitoryStartDate cuando no hay pagos), pero OTROS lectores confían en el
    // campo PERSISTIDO (p. ej. `_recalculateCore` usa `openDebt.accumulatedPunitory`
    // tal cual para el "Total" de Control Mensual) — con 0 ahí, el Total quedaba muy
    // por debajo del Deuda real.
    //
    // NO se puede usar calculateDebtPunitory con skipUpdate=true para esto: en este
    // punto el PaymentTransaction ya se borró pero el MonthlyRecord todavía NO se
    // recalculó (eso pasa más abajo), así que su `amountPaid` sigue siendo el VIEJO
    // (con el pago que se está anulando todavía contado). El auto-heal de
    // calculateDebtPunitory lee ese `amountPaid` desactualizado y REASIGNA en memoria
    // unpaidRentAmount/unpaidServicesAmount a 0 (cree que ya está todo cubierto) —
    // `skipUpdate` solo bloquea la escritura a la base, NO esa reasignación en
    // memoria, así que el resto del cálculo de esa misma llamada (remainingBase,
    // punitoryBase) queda corrompido y devuelve un grossPunitoryToDate ~0 igual.
    // Se calcula el catch-up DIRECTO con calculatePunitoryV2 (función pura, sin
    // auto-heal), mismo patrón que createDebtFromMonthlyRecord/recalculateDebtFromMonthlyRecord.
    let grossPunitoryToDate = 0;
    try {
      const contract = await prisma.contract.findUnique({ where: { id: debt.contractId } });
      if (contract) {
        const holidays = await getHolidaysForYear(debt.periodYear);
        // ANCLA: si la deuda nació de un mes con pago parcial, `punitoryStartDate` es la
        // fecha de ESE pago, no el día 1 del período. El criterio es "¿el mes tuvo un pago
        // propio?" —el mismo que usa `recalculateDebtFromMonthlyRecord`— y NO comparar
        // `punitoryStartDate` contra `new Date(y, m-1, 1)`: hay deudas viejas en producción
        // con el ancla guardada como medianoche UTC del día 1, que en ART cae el día
        // anterior y no matchea nunca. Con esa comparación, un mes sin pagos entraba a la
        // rama de abajo y se le escribía $0 de punitorio acumulado — justo el bug de
        // 2026-07-16 que este bloque existe para evitar.
        // Las que quedan tras la anulación son las previas al cierre. OJO: sólo en el
        // camino standalone la PaymentTransaction del pago YA se borró arriba. Llamados
        // desde `deleteTransaction` (skipTransactionDeletion=true) la borran DESPUÉS, así
        // que hay que excluirla a mano por id — si no, esta rama cree que el mes tuvo un
        // pago propio pre-cierre y se va por `anchorIsPayment`, que devuelve el punitorio
        // impago del record (0 en un mes que nunca se pagó): `accumulatedPunitory` quedaba
        // en $0 y la mora devengada desaparecía (caso Ponce, junio 2026 — $146.523,92
        // borrados y el mes pasando de $415.832,45 a $0).
        const remainingTxs = await db.paymentTransaction.findMany({
          where: {
            monthlyRecordId: debt.monthlyRecordId,
            ...(excludeTransactionId ? { id: { not: excludeTransactionId } } : {}),
          },
          select: { amount: true },
        });
        const anchorIsPayment = remainingTxs.length > 0;

        if (anchorIsPayment) {
          // Bug real (2026-08-26, caso Brunello Ana Carolina — Julio 2026): mismo
          // INVARIANTE que arreglaron `createDebtFromMonthlyRecord` y
          // `recalculateDebtFromMonthlyRecord` con este mismo guard (deac61a), y que esta
          // tercera función hermana se quedó sin aplicar. `accumulatedPunitory` es el
          // punitorio devengado HASTA el ancla; `calculateDebtPunitory` suma el tramo vivo
          // DESDE el ancla. Acá se guardaba el catch-up ancla→HOY —devengado DESPUÉS del
          // ancla—, así que ese tramo se cobraba dos veces y encima compuesto (el acumulado
          // impago entra al `compoundBase`). En producción quedaron $77.508,31 (23/07→20/08)
          // donde iban $19.550,59: $70.128,84 de punitorios de más.
          //
          // Lo devengado hasta el ancla es el punitorio IMPAGO del MonthlyRecord — misma
          // fórmula que usa `recalculateDebtFromMonthlyRecord`. `amountPaid` NO se lee del
          // record: en este punto todavía cuenta el pago que se está anulando (ver el
          // comentario de arriba sobre por qué tampoco sirve calculateDebtPunitory). Se
          // recompone sumando las transacciones que QUEDAN, que en esta rama (sin ningún
          // pago previo de la deuda) son exactamente las previas al cierre.
          const record = await db.monthlyRecord.findUnique({
            where: { id: debt.monthlyRecordId },
            select: { rentAmount: true, servicesTotal: true, ivaAmount: true, punitoryAmount: true },
          });
          if (record) {
            const amountPaidAfterCancel = round2(remainingTxs.reduce((s, t) => s + (t.amount || 0), 0));
            grossPunitoryToDate = calculateImputation({ ...record, amountPaid: amountPaidAfterCancel }).unpaidPunitory;
          } else {
            grossPunitoryToDate = debt.accumulatedPunitory || 0;
          }
        } else {
          // El mes nunca tuvo un pago propio → el ancla es el día 1: `hasPayment` es false en
          // `calculateDebtPunitory`, que recalcula todo desde el día 1 e IGNORA
          // `accumulatedPunitory` (gate caso Airaldi) — no hay duplicación posible. Pero el
          // campo persistido no puede quedar en 0: otros lectores confían en él (p. ej.
          // `_recalculateCore` usa `openDebt.accumulatedPunitory` tal cual para el "Total"
          // de Control Mensual), así que sí se devenga el catch-up desde el día 1 hasta hoy.
          // Regla de base (memoria punitory-base-rule): sin ningún pago (ni de la deuda ni
          // previousRecordPayment del MonthlyRecord), los punitorios van SOLO sobre el
          // alquiler; con un pago previo al cierre, sobre alquiler+servicios.
          const hasPreClosurePayment = (debt.previousRecordPayment || 0) > 0;
          const punitoryBase = hasPreClosurePayment
            ? round2((debt.unpaidRentAmount || 0) + (debt.unpaidServicesAmount || 0))
            : (debt.unpaidRentAmount || 0);
          const liveResult = calculatePunitoryV2(
            getTodayLocalString(),
            debt.periodMonth,
            debt.periodYear,
            punitoryBase,
            contract.punitoryStartDay,
            contract.punitoryGraceDay,
            contract.punitoryPercent,
            holidays,
            null // se cuenta desde el día 1 del período
          );
          grossPunitoryToDate = liveResult.amount || 0;
        }
      }
    } catch (error) {
      console.error('Error recalculando catch-up de punitorios al anular pago:', error);
    }
    newAccumulatedPunitory = grossPunitoryToDate;
  }

  // Determinar lastPaymentDate (el estado se decide más abajo, por el total en vivo)
  let newLastPaymentDate = null;

  // Si quedan pagos previos, tomar el último
  if (debt.payments.length > 1) {
    const previousPayment = debt.payments[debt.payments.length - 2];
    newLastPaymentDate = previousPayment.paymentDate;
  } else {
    newLastPaymentDate = null;
  }

  // Estado después de anular: lo decide el TOTAL en vivo (alquiler + servicios + mora −
  // crédito − pagos que quedan), con la tolerancia de $1 de todos los demás escritores.
  // Antes miraba sólo `unpaidRentAmount − pagos` (ignoraba los servicios, que se imputan
  // primero): si lo pagado cubría el alquiler, decidía por la mora viva desde el pago
  // anterior — 0 si era del mismo día — y la deuda quedaba PAID debiendo plata
  // (auditoría 2026-10-20: "Deuda revertida a PAID" con $67.000 impagos).
  const tempDebt = {
    ...debt,
    amountPaid: newAmountPaid,
    accumulatedPunitory: newAccumulatedPunitory,
    lastPaymentDate: newLastPaymentDate,
  };
  let newStatus;
  if (newAmountPaid <= 0) {
    // Sin pagos propios: OPEN, salvo que el crédito ya la cubra al ancla. No se llama a
    // `calculateDebtPunitory` con amountPaid 0: su auto-heal leería el `amountPaid` del mes
    // todavía sin recalcular (ver el comentario del catch-up de arriba).
    newStatus = isDebtSettledAtAnchor(tempDebt) ? 'PAID' : 'OPEN';
  } else {
    // skipUpdate=true y `db`: lectura dentro de la misma transacción, sin escribir.
    const live = await calculateDebtPunitory(tempDebt, getTodayLocalString(), { db }, true);
    const liveTotal = round2((live.remainingDebt || 0) + (live.unpaidAccumulatedPunitory || 0) + (live.amount || 0));
    newStatus = liveTotal <= 1 ? 'PAID' : 'PARTIAL';
  }

  // IMPORTANTE: Eliminar el DebtPayment ANTES de la query final
  // para que el debt retornado tenga la lista de payments correcta
  await db.debtPayment.delete({
    where: { id: paymentId },
  });

  const updatedDebt = await db.debt.update({
    where: { id: debtId },
    data: {
      amountPaid: newAmountPaid,
      accumulatedPunitory: newAccumulatedPunitory,
      currentTotal: Math.max(debt.unpaidRentAmount + (debt.unpaidServicesAmount || 0) + newAccumulatedPunitory - (debt.appliedCredit || 0) - newAmountPaid, 0),
      lastPaymentDate: newLastPaymentDate,
      status: newStatus,
      closedAt: newStatus === 'PAID' ? (debt.closedAt || new Date()) : null,
    },
    include: {
      contract: {
        include: {
          tenant: { select: { id: true, name: true, dni: true } },
          property: { select: { id: true, address: true } },
        },
      },
      payments: { orderBy: { createdAt: 'asc' } },
    },
  });

  // Recalcular MonthlyRecord si existe. Dentro de una `tx` (llamado desde deleteTransaction,
  // C-05) el recálculo corre INLINE en la misma transacción/lock, igual que C-03/C-04; sin
  // `tx` (endpoint standalone de anular pago) se preserva el comportamiento async de siempre.
  // Siempre inline dentro de la transacción (el camino standalone ahora también abre una).
  if (debt.monthlyRecordId) {
    const { recalculateMultipleRecords } = require('./monthlyRecordService');
    await recalculateMultipleRecords([debt.monthlyRecordId], db, true);
  }

  return {
    debt: updatedDebt,
    message: `Pago de ${payment.amount.toLocaleString('es-AR')} anulado. Deuda revertida a ${newStatus}.`,
  };
};

/**
 * Condonar una deuda (marcarla como pagada sin cobrar).
 */
const forgiveDebt = async (debtId, observations = 'Deuda condonada') => {
  // Lectura previa SOLO para el fail-fast (no usar para ningún cálculo: se relee
  // fresca bajo el lock, dentro de la transacción).
  const debtPre = await prisma.debt.findUnique({
    where: { id: debtId },
    select: { id: true, contractId: true, status: true, monthlyRecordId: true },
  });

  if (!debtPre) throw new Error('Deuda no encontrada');
  if (debtPre.status === 'PAID') throw new Error('Esta deuda ya está pagada');

  // A-14 (AUDITORIA_FUNCIONAL_2026-07-10.md): antes el recálculo corría ASYNC
  // (recalculateMonthlyRecord → setImmediate(processDirtyRecords)); el
  // `findUnique` de retorno podía ver el estado VIEJO del record (todavía sin
  // el recálculo aplicado), y el forzado de COMPLETE de acá competía en
  // carrera con el worker async, que podía revertirlo a PENDING (
  // `_recalculateCore` no conoce `balanceForgiven`, así que una condonación
  // sin ningún pago real recalcula PENDING y pisa el COMPLETE que este mismo
  // forgiveDebt acababa de forzar — caso real: Amaya Nelida, mes PARTIAL con
  // deuda ya saldada). Fix: correr todo (update de la deuda + recálculo +
  // forzado de COMPLETE) en UNA transacción con el mismo advisory lock por
  // contrato que usan payDebt/registerPayment/cancelDebtPayment, y con el
  // recálculo INLINE (no fire-and-forget) para que no haya ventana de carrera.
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext('${debtPre.contractId}'))`);

    const debt = await tx.debt.findUnique({ where: { id: debtId } });
    if (!debt) throw new Error('Deuda no encontrada');
    if (debt.status === 'PAID') throw new Error('Esta deuda ya está pagada');

    const updatedDebt = await tx.debt.update({
      where: { id: debtId },
      data: {
        status: 'PAID',
        closedAt: new Date(),
        observations,
      },
    });

    if (debt.monthlyRecordId) {
      const { recalculateMultipleRecords } = require('./monthlyRecordService');
      await recalculateMultipleRecords([debt.monthlyRecordId], tx, true);

      // La condonación queda GRABADA en el mes (`balanceForgiven`), igual que "condonar saldo"
      // del Control Mensual. Antes sólo se forzaba COMPLETE y el próximo recálculo lo
      // revertía: 11 meses condonados en producción volvían a figurar debiendo (Barrios
      // jun-2026: −$206.253; auditoría 2026-10-20). Con `balanceForgivenAt` la mora del mes
      // se congela el día de la condonación (computeLiveRecordPunitory).
      let updatedRecord = await tx.monthlyRecord.findUnique({ where: { id: debt.monthlyRecordId } });
      const pending = round2(-(updatedRecord.balance || 0) - (updatedRecord.balanceForgiven || 0));
      if (pending > 0.01) {
        await tx.monthlyRecord.update({
          where: { id: debt.monthlyRecordId },
          data: {
            balanceForgiven: round2((updatedRecord.balanceForgiven || 0) + pending),
            balanceForgivenAt: new Date(),
          },
        });
        await recalculateMultipleRecords([debt.monthlyRecordId], tx, true);
        updatedRecord = await tx.monthlyRecord.findUnique({ where: { id: debt.monthlyRecordId } });
      }
      if (updatedRecord.status !== 'COMPLETE') {
        await tx.monthlyRecord.update({
          where: { id: debt.monthlyRecordId },
          data: {
            status: 'COMPLETE',
            isPaid: true,
            isCancelled: true,
            fullPaymentDate: new Date(),
          },
        });
      }
    }

    return updatedDebt;
  }, { timeout: 15000 });
};

/**
 * Recalcular una deuda cuando el MonthlyRecord cambia (ej: se anula un pago previo al cierre)
 */
const recalculateDebtFromMonthlyRecord = async (debtId, monthlyRecordId, db = prisma) => {
  const debt = await db.debt.findUnique({
    where: { id: debtId },
    include: { payments: true },
  });

  if (!debt) {
    return null;
  }

  const rawRecord = await db.monthlyRecord.findUnique({
    where: { id: monthlyRecordId },
    include: {
      transactions: { include: { concepts: { select: { type: true, amount: true } } } },
      services: { include: { conceptType: { select: { name: true, category: true } } } },
    },
  });

  if (!rawRecord) {
    return null;
  }

  // Sólo cuentan los pagos PREVIOS al cierre (los que existían cuando nació la deuda). Las
  // PaymentTransaction posteriores son el espejo de los pagos de la propia deuda (`payDebt`
  // las crea para el Historial): contarlas acá descontaba esos pagos DOS veces — una en
  // `unpaidRentAmount` y otra en `debt.amountPaid`. Bug real (auditoría 2026-10-20): anular
  // el pago previo al cierre de una deuda con pagos propios BAJABA la deuda ~$48.000 en vez
  // de subirla. Se ordenan por fecha de pago (no por `createdAt`, ni sin orden): el ancla es
  // el último pago por fecha aunque se haya cargado antes.
  const debtCreatedAt = debt.createdAt ? new Date(debt.createdAt).getTime() : Infinity;
  const preCloseTxs = (rawRecord.transactions || [])
    .filter((t) => !t.createdAt || new Date(t.createdAt).getTime() < debtCreatedAt)
    .sort((x, y) => (new Date(x.paymentDate) - new Date(y.paymentDate)) || (new Date(x.createdAt) - new Date(y.createdAt)));
  const monthlyRecord = {
    ...rawRecord,
    transactions: preCloseTxs,
    amountPaid: round2(preCloseTxs.reduce((sum, t) => sum + (t.amount || 0), 0)),
  };

  // Recalcular el "ancla" de punitorios (accumulatedPunitory + punitoryStartDate)
  // EXACTAMENTE igual que createDebtFromMonthlyRecord — no solo alquiler/servicios.
  // Bug real (2026-07-16, caso C20 Junio): esta función solo recalculaba
  // unpaidRent/unpaidServices; si se borraba una transacción PREVIA al cierre del
  // mes (la que quedó registrada en `previousRecordPayment` al crear la deuda),
  // `unpaidRentAmount` volvía a subir correctamente pero `accumulatedPunitory` y
  // `punitoryStartDate` quedaban congelados con el pago ya borrado —el punitorio
  // vivo (calculateDebtPunitory) seguía contando desde la fecha de ESE pago en vez
  // de desde el día 1 del período, sub-contando el punitorio real adeudado.
  //
  // GUARD (debt.amountPaid === 0, mismo criterio que el guard de calculateDebtPunitory):
  // si la deuda YA tiene pagos propios (vía payDebt/DebtPayment), accumulatedPunitory
  // es responsabilidad de ESE ciclo de vida —congelado/actualizado por payDebt en cada
  // pago— y no debe recalcularse acá desde el MonthlyRecord (que puede no tener ninguna
  // transacción propia si todo se pagó contra la deuda). Sin este guard, una deuda con
  // punitorios pendientes pero ya con pagos propios perdía ese punitorio pendiente.
  let accumulatedPunitory = debt.accumulatedPunitory || 0;
  let punitoryStartDate = debt.punitoryStartDate;
  let creditCoveredCharges = !!debt.creditCoveredCharges;

  if ((debt.amountPaid || 0) === 0) {
    const contract = await db.contract.findUnique({ where: { id: debt.contractId } });
    // Mismo bruto que `computeDebtDraft`: adeudado al último pago + mora que pagaron los
    // pagos previos (si no, con 2+ pagos pre-cierre se descuenta dos veces).
    let currentPunitoryAmount = round2((monthlyRecord.punitoryAmount || 0)
      + (preCloseTxs.length > 1 ? sumPunitoryConcepts(preCloseTxs.slice(0, -1)) : 0));

    const anchorIsPayment = !!(monthlyRecord.transactions && monthlyRecord.transactions.length > 0);

    if (anchorIsPayment) {
      const lastTx = monthlyRecord.transactions[monthlyRecord.transactions.length - 1];
      punitoryStartDate = new Date(lastTx.paymentDate);
    } else {
      punitoryStartDate = new Date(monthlyRecord.periodYear, monthlyRecord.periodMonth - 1, 1);
    }

    // Saldo a favor tardío: mismo criterio que `computeDebtDraft`.
    const lateCredit = contract ? await lateCreditAnchor(monthlyRecord, preCloseTxs, contract, db) : null;
    creditCoveredCharges = !!lateCredit;
    if (lateCredit && anchorIsPayment) {
      currentPunitoryAmount = round2(currentPunitoryAmount + lateCredit.paidByCredit);
    } else if (lateCredit) {
      currentPunitoryAmount = lateCredit.punitory;
      punitoryStartDate = new Date(lateCredit.startDate);
    }

    // Mismo invariante que createDebtFromMonthlyRecord (ver su comentario, caso Brunello
    // julio 2026): el catch-up solo puede aplicarse cuando el ancla es el día 1. Con ancla =
    // fecha del pago parcial, calculateDebtPunitory ya devenga ese tramo en vivo, y sumarlo
    // acá lo cobraba dos veces — peor todavía en esta función, que corre en CADA edición de
    // un servicio del mes cerrado con el `getTodayLocalString()` de ese momento, así que el
    // solapamiento crecía en cada toque.
    if (!lateCredit && !anchorIsPayment && contract && monthlyRecord.status !== 'COMPLETE' && !monthlyRecord.punitoryForgiven) {
      try {
        const amountPaid = monthlyRecord.amountPaid || 0;
        const servicesTotal = monthlyRecord.servicesTotal || 0;
        const ivaAmount = monthlyRecord.ivaAmount || 0;
        // `appliedCredit`: misma regla que en createDebtFromMonthlyRecord (2026-08-26) —
        // si el saldo a favor arrastrado cubre el alquiler, no se devengan punitorios.
        const unpaidRentBase = computePunitoryBase({
          rentAmount: monthlyRecord.rentAmount,
          servicesTotal,
          ivaAmount,
          amountPaid,
          appliedCredit: monthlyRecord.previousBalance || 0,
        });
        const lastPaymentDate = null; // sin transacciones: se cuenta desde el día 1 del período
        const calculationDate = getTodayLocalString();
        const holidays = await getHolidaysForYear(monthlyRecord.periodYear);
        const liveResult = calculatePunitoryV2(
          calculationDate,
          monthlyRecord.periodMonth,
          monthlyRecord.periodYear,
          unpaidRentBase,
          contract.punitoryStartDay,
          contract.punitoryGraceDay,
          contract.punitoryPercent,
          holidays,
          lastPaymentDate
        );
        currentPunitoryAmount = (monthlyRecord.punitoryAmount || 0) + liveResult.amount;
      } catch (error) {
        console.error('Error recalculando catch-up de punitorios:', error);
        // Fallback al valor congelado si el cálculo falla.
      }
    }
    accumulatedPunitory = currentPunitoryAmount;
  }

  // Recalcular unpaidRent y unpaidServices basado en el estado actual del MonthlyRecord
  // (con el punitorio recién recalculado inyectado, mismo patrón que createDebtFromMonthlyRecord).
  const recordWithCurrentPunitorios = { ...monthlyRecord, punitoryAmount: accumulatedPunitory };
  // Sin pagos propios se recalculan juntos el reparto y la mora (siempre con los recibos).
  // Con pagos propios la mora de entrada es la guardada: mismo criterio con que se creó.
  const { unpaidRent, unpaidPunitory, unpaidServices, totalOriginal } = (debt.amountPaid || 0) === 0
    ? calculateImputation(recordWithCurrentPunitorios, { transactions: preCloseTxs })
    : imputationForExistingDebt(recordWithCurrentPunitorios, preCloseTxs, debt);

  const totalBase = unpaidRent + unpaidServices;
  // currentTotal (CON punitorios y saldo a favor aplicado) es la fuente de verdad para
  // decidir si la deuda quedó saldada — mismo criterio y tolerancia ($1) que payDebt().
  // Bug real (2026-07-14, 6 casos confirmados en producción): antes se comparaba
  // `amountPaid >= totalBase` SIN punitorios ni appliedCredit, así que una deuda con
  // punitorios pendientes podía marcarse 'PAID' con currentTotal > 0 — y como esta
  // función (a diferencia de payDebt) nunca tocaba el MonthlyRecord, el mes quedaba
  // congelado en 'PARTIAL' mientras la Deuda decía 'PAID' (Control Mensual vs Liquidación
  // mostraban estados distintos para el mismo período).
  const newCurrentTotal = round2(Math.max(totalBase + unpaidPunitory - (debt.appliedCredit || 0) - debt.amountPaid, 0));

  // Recalcular el status
  let newStatus = 'OPEN';
  let closedAt = null;

  if (newCurrentTotal <= 1) {
    newStatus = 'PAID';
    closedAt = debt.closedAt || new Date();
  } else if (debt.amountPaid > 0) {
    newStatus = 'PARTIAL';
  }

  // Actualizar la deuda
  const updatedDebt = await db.debt.update({
    where: { id: debtId },
    data: {
      originalAmount: totalOriginal,
      unpaidRentAmount: unpaidRent,
      unpaidServicesAmount: unpaidServices,
      previousRecordPayment: monthlyRecord.amountPaid || 0,
      accumulatedPunitory: unpaidPunitory,
      punitoryStartDate,
      creditCoveredCharges,
      currentTotal: newCurrentTotal,
      status: newStatus,
      closedAt,
    },
    include: {
      payments: true,
      contract: {
        include: {
          tenant: { select: { id: true, name: true, dni: true } },
          property: { select: { id: true, address: true } },
        },
      },
    },
  });

  // Sincronizar el MonthlyRecord del período con la deuda (mismo patrón que payDebt()):
  // si la deuda quedó saldada, el mes tiene que quedar COMPLETE. Sin esto es como
  // reapareció el bug real de arriba.
  if (newStatus === 'PAID' && monthlyRecord.status !== 'COMPLETE') {
    await db.monthlyRecord.update({
      where: { id: monthlyRecordId },
      data: {
        status: 'COMPLETE',
        isPaid: true,
        isCancelled: true,
        fullPaymentDate: monthlyRecord.fullPaymentDate || debt.lastPaymentDate || new Date(),
      },
    });
  }

  return updatedDebt;
};

/**
 * Snapshot de los campos de la deuda de un mes que una mutación de servicios puede mover.
 * Devuelve `null` si el mes no tiene deuda.
 *
 * Lo consume `monthlyServiceService.settleRecordsWithDebt` para saber, comparando antes y
 * después del sync, si hace falta la segunda pasada de recálculo del mes. Vive acá y no allá
 * para que el módulo de servicios no tenga que conocer la tabla `debts`.
 */
const getDebtSyncSnapshot = async (monthlyRecordId) => prisma.debt.findUnique({
  where: { monthlyRecordId },
  select: {
    unpaidRentAmount: true, unpaidServicesAmount: true, currentTotal: true, status: true,
  },
});

/**
 * Sincronizar los cargos impagos de la deuda asociada a un MonthlyRecord.
 *
 * Se llama cuando se agrega / edita / quita un servicio en un mes que YA generó
 * deuda. Antes, agregar un servicio actualizaba el mes pero NO la deuda: el servicio
 * no se sumaba a la deuda ni se le calculaban punitorios. Acá recalculamos los cargos
 * impagos desde los servicios actuales del mes (mismo criterio que
 * createDebtFromMonthlyRecord: servicios netos + IVA, imputando primero los pagos del
 * mes a servicios) y los escribimos en la deuda.
 *
 * Escribe servicios impagos SIEMPRE, y alquiler impago sólo cuando la deuda todavía no
 * tiene pagos propios (`debt.amountPaid === 0`) — mismo criterio que el auto-heal de
 * `calculateDebtPunitory` y que el guard de `recalculateDebtFromMonthlyRecord`: con
 * pagos propios, el ancla de alquiler/punitorios es responsabilidad de `payDebt`.
 *
 * Por qué el alquiler (cambio 2026-08-27, caso Ciuro mayo 2026): cuando el descuento del
 * mes SUPERA a los servicios reales, `servicesTotal` queda negativo y `calculateImputation`
 * pliega ese exceso dentro de `unpaidRent` (no dentro de `unpaidServices`, que queda en 0).
 * Mientras esta función sólo tocaba servicios, borrar el descuento no tenía forma de
 * devolverle al alquiler lo que se le había restado: la deuda quedaba cobrando de menos
 * para siempre. Con un descuento como único servicio del mes era todavía peor — el
 * early-return de abajo la volvía un no-op total (`unpaidServices` 0 → 0).
 *
 * NO toca los punitorios acumulados ni `punitoryStartDate`: eso lo hace
 * `recalculateDebtFromMonthlyRecord`, y hacerlo acá rompería el invariante del ancla
 * (correrlo en cada edición de servicio con el `getTodayLocalString()` del momento hacía
 * crecer el solapamiento del tramo vivo, ver su comentario). Los punitorios sobre el
 * servicio nuevo los aplica `calculateDebtPunitory` vía punitoryBase = saldo restante.
 */
const syncDebtServicesFromRecord = async (monthlyRecordId) => {
  const debt = await prisma.debt.findUnique({ where: { monthlyRecordId } });
  if (!debt) return null;

  const record = await prisma.monthlyRecord.findUnique({
    where: { id: monthlyRecordId },
    select: {
      rentAmount: true, includeIva: true, amountPaid: true,
      punitoryAmount: true, previousBalance: true,
      services: { select: { amount: true, conceptType: { select: { name: true, category: true } } } },
      transactions: {
        select: { amount: true, createdAt: true, paymentDate: true, punitoryForgiven: true, concepts: { select: { type: true, amount: true } } },
      },
    },
  });
  if (!record) return null;
  // Recibos previos al cierre (los posteriores son espejo de los pagos de la deuda).
  const preCloseTxs = (record.transactions || [])
    .filter((t) => new Date(t.createdAt).getTime() < new Date(debt.createdAt).getTime());

  // servicesTotal NETO — mismo criterio que _recalculateCore: descuentos/bonificaciones restan
  let servicesTotal = 0;
  for (const s of record.services) {
    if (s.conceptType.category === 'DESCUENTO' || s.conceptType.category === 'BONIFICACION') {
      servicesTotal -= Math.abs(s.amount);
    } else {
      servicesTotal += s.amount;
    }
  }
  const ivaAmount = record.includeIva ? round2(record.rentAmount * 0.21) : 0;

  // previousBalance negativo: nunca usarlo como "crédito negativo" en la imputación.
  // Un previousBalance negativo corrupto (caso Yocsina: arrastre de un mes borrado)
  // haría que calculateImputation crea que NADA está cubierto e inflaría los
  // servicios impagos de la deuda. Solo cuenta como crédito si es saldo a favor (> 0).
  //
  // Bug real (2026-07-16, caso "pago primero, IVA después"): acá NO se puede usar
  // `record.amountPaid` — una vez que la deuda tiene pagos propios, `payDebt` espeja
  // cada pago como una PaymentTransaction sobre este mismo MonthlyRecord (para que
  // Historial de Pagos lo muestre), así que `record.amountPaid` termina incluyendo
  // pagos hechos DESPUÉS de cerrar la deuda. `payDebt` nunca decrementa
  // `unpaidServicesAmount` (es un ancla BRUTA; el neteo real vive en
  // `debt.amountPaid`/`currentTotal` agregados, con su propio reparto por concepto
  // vía servicesPortion/rentPortion/punitoryPortion). Si acá se neteara de nuevo
  // contra `record.amountPaid`, un pago viejo (que fue a alquiler/punitorios, antes
  // de que existiera el IVA) se "reasignaba" retroactivamente a cubrir el IVA nuevo,
  // ocultando que sigue impago. `debt.previousRecordPayment` es el único monto que
  // SÍ debe netear acá: es lo pagado ANTES de cerrar el mes (congelado al crear la
  // deuda, nunca tocado por payDebt), la misma base que usó calculateImputation en
  // ese momento.
  const { unpaidRent, unpaidServices } = imputationForExistingDebt({
    rentAmount: record.rentAmount,
    servicesTotal,
    ivaAmount,
    punitoryAmount: record.punitoryAmount || 0,
    amountPaid: debt.previousRecordPayment || 0,
    previousBalance: Math.max(record.previousBalance || 0, 0),
    services: record.services,
  }, preCloseTxs, debt);

  // Con pagos propios el alquiler impago no se toca (ver docblock): se conserva el
  // almacenado y sólo se sincronizan los servicios.
  const storedRent = round2(debt.unpaidRentAmount || 0);
  const storedServices = round2(debt.unpaidServicesAmount || 0);
  const newUnpaidRent = (debt.amountPaid || 0) === 0 ? round2(unpaidRent) : storedRent;
  const newUnpaidServices = round2(unpaidServices);

  // El early-return tiene que mirar los DOS montos. Mirando sólo servicios, el caso
  // "el descuento es el único servicio del mes" salía por acá sin hacer nada
  // (unpaidServices 0 → 0) y el alquiler quedaba descontado.
  if (newUnpaidServices === storedServices && newUnpaidRent === storedRent) return debt;

  // `originalAmount` se mantiene por el delta de lo adeudado (alquiler + servicios), no
  // sólo por el de servicios: así sigue siendo reversible cuando el descuento se carga y
  // después se borra, y conserva el punitorio que ya tenía adentro desde la creación.
  const delta = round2((newUnpaidRent + newUnpaidServices) - (storedRent + storedServices));
  const newCurrentTotal = round2(
    Math.max(newUnpaidRent + newUnpaidServices + (debt.accumulatedPunitory || 0) - (debt.appliedCredit || 0) - (debt.amountPaid || 0), 0)
  );
  const newOriginal = round2((debt.originalAmount || 0) + delta);

  // Decisión del usuario (2026-07-16): una deuda PAID SÍ se reabre si aparece una
  // obligación nueva (p. ej. IVA agregado después de haber pagado todo) — es plata
  // real que pasaría a no cobrarse nunca si se dejara "PAID" con $0. Si sigue sin
  // quedar nada pendiente, se mantiene/vuelve a PAID.
  const newStatus = newCurrentTotal > 1
    ? ((debt.amountPaid || 0) > 0 ? 'PARTIAL' : 'OPEN')
    : 'PAID';
  const newClosedAt = newStatus === 'PAID' ? (debt.closedAt || new Date()) : null;

  return prisma.debt.update({
    where: { id: debt.id },
    data: {
      unpaidRentAmount: newUnpaidRent,
      unpaidServicesAmount: newUnpaidServices,
      currentTotal: newCurrentTotal,
      originalAmount: newOriginal,
      status: newStatus,
      closedAt: newClosedAt,
    },
  });
};

/**
 * Sincronizar el saldo a favor aplicado (`appliedCredit`) de la deuda con el
 * `previousBalance` ACTUAL (en vivo) del MonthlyRecord de origen.
 *
 * Bug reportado por el usuario (2026-07-12): `appliedCredit` se calculaba UNA
 * SOLA VEZ al crear la deuda (`createDebtFromMonthlyRecord:177`) y nunca se
 * volvía a tocar. Si el `previousBalance` del mes cambiaba DESPUÉS (por un
 * recálculo real: se anula un pago anterior, se deshace un ajuste, etc.),
 * Control Mensual mostraba el saldo a favor NUEVO (en vivo, vía
 * `record.previousBalance`) pero la ficha de Deuda seguía mostrando el VIEJO
 * (congelado en `appliedCredit`) — la columna "Debe Sig." y el monto de la
 * deuda divergían para el mismo concepto.
 *
 * Decisión del usuario (2026-07-12): gana el valor EN VIVO. Se llama desde
 * `_recalculateCore` (monthlyRecordService.js), cada vez que termina de
 * calcular el `previousBalance` final de un mes que ya tiene una Debt
 * asociada no pagada, pasándole ese mismo valor.
 *
 * Alcance acotado a propósito (mismo criterio que `syncDebtServicesFromRecord`):
 * SOLO toca `appliedCredit` y `currentTotal`. NO toca `unpaidRentAmount`,
 * `unpaidServicesAmount`, `accumulatedPunitory` ni `status` — esos son
 * responsabilidad de otros eventos/funciones (`recalculateDebtFromMonthlyRecord`,
 * `syncDebtServicesFromRecord`, `payDebt`). Misma fórmula de clamp que
 * `createDebtFromMonthlyRecord:177` (`min(max(previousBalance,0), totalImpago)`).
 *
 * Bug real (2026-07-14, caso "C21_credit_to_debt"): el TOPE de crédito a
 * sincronizar usaba `accumulatedPunitory` CONGELADO (el valor guardado al
 * crear/cerrar la deuda), no los punitorios que siguen corriendo EN VIVO desde
 * entonces. Con una deuda vieja (136+ días) el congelado puede ser $0 mientras
 * el vivo ya es $244.800 — el tope quedaba clampeado muy bajo y nunca dejaba
 * subir `appliedCredit` hasta el crédito real disponible, aunque hubiera de
 * sobra para cubrirlo todo (Control Mensual mostraba "Debe Sig. $40.000"
 * correcto pero "Deuda" mostraba de más).
 *
 * OJO: esto SOLO afecta el TOPE del clamp (`newAppliedCredit`) — `currentTotal`
 * (el campo guardado) se sigue calculando sobre `totalUnpaidBase` CONGELADO,
 * igual que en el resto de este archivo (payDebt, recalculateDebtFromMonthlyRecord).
 * `currentTotal` es una foto congelada; el total EN VIVO para mostrar al
 * usuario es `computeLiveDebtTotal().liveCurrentTotal`, que ya suma punitorios
 * en vivo por su cuenta — sumarlos ACÁ TAMBIÉN los contaba dos veces (regresión
 * real: un test existente esperaba currentTotal=100000 con accumulatedPunitory
 * congelado en 0, y con ese doble conteo daba 121000, de más).
 */
const syncDebtAppliedCreditFromRecord = async (
  debtId, currentPreviousBalance, tx = prisma, preloaded = null, calculationDate = getTodayLocalString(),
) => {
  const debt = await tx.debt.findUnique({ where: { id: debtId } });
  if (!debt || debt.status === 'PAID') return null;

  const totalUnpaidBase = round2(
    (debt.unpaidRentAmount || 0) + (debt.unpaidServicesAmount || 0) + (debt.accumulatedPunitory || 0)
  );
  // Tope del clamp: SÍ incluye punitorios en vivo (no solo el congelado), para
  // no perder crédito sobrante que en la realidad ya alcanza a cubrirlos.
  //
  // Con algún pago (`hasPayment`) el congelado entra BRUTO, no `unpaidAccumulatedPunitory`: ése
  // ya viene neto del propio `appliedCredit` que este tope tiene que acotar, y el cálculo se
  // vuelve circular — cuando el crédito cubría la mora, el tope la excluía y el crédito
  // bajaba justo esa mora, que reaparecía como saldo a favor fantasma en el mes siguiente
  // (caso Yocsina 1615, Julio 2026: $97.200 de mora pagados con crédito → $97.886 a favor en
  // Agosto). Sin ningún pago el congelado está contenido en la mora en vivo (ver
  // `isDebtSettledAtAnchor`) y se sigue sin sumar.
  //
  // `calculationDate`: el día en que el crédito llegó (lo pasa `_recalculateCore`: la fecha del
  // pago que generó el sobrante). La deuda se salda con la mora devengada HASTA ESE DÍA, igual
  // que si ese mismo pago se hubiera imputado a esta deuda con "Pagar varios". Si el crédito no
  // alcanza, sólo topea `appliedCredit` y la deuda sigue abierta devengando a hoy.
  const livePunitory = await calculateDebtPunitory(debt, calculationDate, { ...(preloaded || {}), db: tx }, true);
  const liveTotalCeiling = debtHasPayment(debt)
    ? round2(Math.max(
      (debt.unpaidRentAmount || 0) + (debt.unpaidServicesAmount || 0) + (debt.accumulatedPunitory || 0)
      + (livePunitory.amount || 0) - (debt.amountPaid || 0), 0,
    ))
    : round2(
      (debt.unpaidRentAmount || 0) + (debt.unpaidServicesAmount || 0)
      + (livePunitory.unpaidAccumulatedPunitory || 0) + (livePunitory.amount || 0)
    );
  const newAppliedCredit = round2(Math.min(Math.max(currentPreviousBalance || 0, 0), liveTotalCeiling));

  const newCurrentTotal = round2(
    Math.max(totalUnpaidBase - newAppliedCredit - (debt.amountPaid || 0), 0)
  );

  // Una deuda que el SALDO A FAVOR cubre entera está saldada, aunque no haya entrado un
  // peso de efectivo: `payDebt` es el único que la cerraba, así que estas quedaban en OPEN
  // para siempre y la pantalla las mostraba como impagas con total $0 (reportado
  // 2026-09-28: un julio enteramente cubierto por el sobrante de junio seguía figurando
  // como deuda abierta). Se limita al caso limpio —sin pagos propios— para no tocar la
  // lógica de cierre de las deudas que sí cobraron efectivo, que vive en `payDebt`.
  //
  // `accumulatedPunitory` se congela en el bruto a la fecha, exactamente como hace
  // `payDebt`: a partir de acá el crédito cubrió ESA mora, y es lo que `_punitoryOutsideConcepts`
  // necesita leer para reponerla en el bruto del mes.
  const settledByLiveCredit = (debt.amountPaid || 0) === 0
    && liveTotalCeiling > 0
    && newAppliedCredit >= liveTotalCeiling - 1;
  // Saldada al ancla con el crédito nuevo (ver `isDebtSettledAtAnchor`). Sin esto, una deuda
  // con pago previo al cierre que el crédito cubría entera quedaba OPEN con $0 para siempre
  // (caso Yocsina, Julio 2026). Acá la mora congelada ya está cubierta: no se toca.
  const settledAtAnchor = isDebtSettledAtAnchor({ ...debt, appliedCredit: newAppliedCredit });
  const settledByCredit = settledByLiveCredit || settledAtAnchor;

  // Sin cambios que escribir. El chequeo va DESPUÉS de `settledByCredit` a propósito: una
  // deuda que ya tenía el crédito bien aplicado pero seguía en OPEN salía por acá y nunca
  // llegaba a cerrarse (reportado 2026-09-28: julio con crédito $1.213.155,02 y total $0
  // seguía figurando como deuda abierta recálculo tras recálculo).
  if (!settledByCredit && newAppliedCredit === round2(debt.appliedCredit || 0)) return debt;

  return tx.debt.update({
    where: { id: debt.id },
    data: {
      appliedCredit: newAppliedCredit,
      ...creditLostReset({ ...debt, appliedCredit: newAppliedCredit }),
      currentTotal: settledByCredit ? 0 : newCurrentTotal,
      ...(settledByCredit ? {
        accumulatedPunitory: round2(livePunitory.grossPunitoryToDate || 0),
        status: 'PAID',
        closedAt: debt.closedAt || new Date(),
      } : {}),
    },
  });
};

/**
 * Reabrir una deuda PAID que estaba saldada por el saldo a favor si ese saldo bajó.
 *
 * Sólo toca deudas que el crédito realmente saldaba (neto al ancla ≤ $1 con el crédito
 * guardado): una deuda CONDONADA (`forgiveDebt`) queda PAID debiendo, y una baja de crédito no
 * la reabre — la condonación la cubre. Devuelve la deuda actualizada o `null` si no cambió.
 */
const reopenDebtIfCreditLost = async (debtId, currentPreviousBalance, tx = prisma) => {
  const debt = await tx.debt.findUnique({ where: { id: debtId } });
  if (!debt || debt.status !== 'PAID') return null;
  if (debtNetAtAnchor(debt) > 1) return null; // no la saldaba el crédito (p. ej. condonada)

  const newAppliedCredit = round2(Math.min(Math.max(currentPreviousBalance || 0, 0), debt.appliedCredit || 0));
  if (newAppliedCredit >= round2(debt.appliedCredit || 0)) return null;

  const newNet = debtNetAtAnchor({ ...debt, appliedCredit: newAppliedCredit });
  const stillCovered = newNet <= 1;
  return tx.debt.update({
    where: { id: debt.id },
    data: {
      appliedCredit: newAppliedCredit,
      ...creditLostReset({ ...debt, appliedCredit: newAppliedCredit }),
      currentTotal: Math.max(newNet, 0),
      ...(stillCovered ? {} : {
        status: (debt.amountPaid || 0) > 0 ? 'PARTIAL' : 'OPEN',
        closedAt: null,
      }),
    },
  });
};

module.exports = {
  debtNetAtAnchor,
  debtHasPayment,
  computeDebtDraft,
  reopenDebtIfCreditLost,
  isDebtSettledAtAnchor,
  buildDebtData,
  createDebtFromMonthlyRecord,
  calculateDebtPunitory,
  getDebtSyncSnapshot,
  syncDebtServicesFromRecord,
  syncDebtAppliedCreditFromRecord,
  calculateImputation,
  preloadDebtDependencies,
  computeLiveDebtTotal,
  payDebt,
  payDebtsBulk,
  previewBulkDebtPayment,
  cancelDebtPayment,
  forgiveDebt,
  recalculateDebtFromMonthlyRecord,
  getOpenDebts,
  getDebts,
  getDebtsSummary,
  canPayCurrentMonth,
  getUnpaidPeriods,
  expandToChain,
  ensureDebtsForContractChain,
};
