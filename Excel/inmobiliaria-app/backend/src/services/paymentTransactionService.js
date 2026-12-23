// Payment Transaction Service - Register and manage payment transactions
const { previousRecordCreditDate } = require('./creditDate');
const { calculatePunitoryV2, getHolidaysForYear, round2, computePunitoryBase, computeLiveRecordPunitory, creditPaidFrozenPunitory, storedCreditPaidPunitory } = require('../utils/punitory');
const { formatServiceLabel } = require('../utils/serviceLabel');
const { computeCoverage, applyCascade } = require('../utils/paymentCoverage');
const { sumPunitoryConcepts } = require('../utils/helpers');
const { recalculateMonthlyRecord, recalculateMultipleRecords } = require('./monthlyRecordService');
const { canPayCurrentMonth, ensureDebtsForContractChain } = require('./debtService');

const prisma = require('../lib/prisma');
const { contractMonthOfRecord } = require('../utils/contractMonth');

const RECORD_SELECT = {
  id: true, groupId: true, contractId: true, monthNumber: true,
  periodMonth: true, periodYear: true, rentAmount: true,
  servicesTotal: true, previousBalance: true, amountPaid: true,
  punitoryAmount: true, punitoryDays: true, punitoryForgiven: true,
  includeIva: true, status: true, isPostExpiry: true,
  contract: {
    select: {
      id: true, punitoryStartDay: true, punitoryGraceDay: true, punitoryPercent: true,
      rescindedAt: true, startDate: true, startMonth: true, durationMonths: true,
    },
  },
  services: {
    select: {
      id: true, amount: true, description: true, cuotaNumber: true, cuotaTotal: true,
      conceptType: { select: { category: true, name: true, label: true } },
    },
  },
};

/**
 * A-15: siguiente número de recibo, atómico y monotónico por grupo.
 * Usa el contador dedicado `ReceiptSequence` (nunca decrece, a diferencia de
 * `paymentTransaction.count()`, que bajaba con cada borrado y repetía números ya
 * emitidos). `upsert` con `{ increment: 1 }` es una única operación atómica a nivel
 * SQL (Postgres la traduce a INSERT ... ON CONFLICT DO UPDATE), así que dos pagos
 * concurrentes del mismo grupo (incluso de contratos distintos, fuera del alcance
 * del advisory lock por contrato) no pueden obtener el mismo número. El
 * `@@unique([groupId, receiptNumber])` del schema es el backstop final.
 */
const nextReceiptNumber = async (tx, groupId) => {
  const seq = await tx.receiptSequence.upsert({
    where: { groupId },
    create: { groupId, lastNumber: 1 },
    update: { lastNumber: { increment: 1 } },
  });
  return `REC-${String(seq.lastNumber).padStart(6, '0')}`;
};

/**
 * Register a payment transaction against a MonthlyRecord
 */
const registerPayment = async (groupId, monthlyRecordId, data) => {
  const {
    paymentDate,
    amount,
    paymentMethod = 'EFECTIVO',
    forgivePunitorios = false,
    generateReceipt = false,
    observations,
  } = data;

  // Lectura previa SOLO para el chequeo de orden cronológico (no usar para ningún
  // cálculo numérico: el record se relee fresco bajo el lock, dentro de la transacción).
  const recordPre = await prisma.monthlyRecord.findUnique({
    where: { id: monthlyRecordId },
    select: { id: true, groupId: true, contractId: true, periodMonth: true, periodYear: true },
  });

  if (!recordPre || recordPre.groupId !== groupId) {
    throw new Error('Registro mensual no encontrado');
  }

  // Un mes anterior terminado sin Deuda que debe (ver `unclosedMonths.js`) se pasa a Deuda
  // ANTES del chequeo de orden: así bloquea como cualquier deuda y, si ESTE mes es uno de
  // ésos, el cobro va por la deuda (`assertPaymentAllowed` → "mes en deuda").
  await ensureDebtsForContractChain(groupId, recordPre.contractId);

  // BLOQUEO: Verificar orden cronológico. Solo se puede pagar el período impago
  // más antiguo de la cadena (deudas + meses pendientes). Pasamos el período de
  // ESTE record para que, si es el más viejo, se permita; si hay algo anterior, se bloquee.
  const debtCheck = await canPayCurrentMonth(groupId, recordPre.contractId, {
    periodMonth: recordPre.periodMonth,
    periodYear: recordPre.periodYear,
  });
  if (!debtCheck.canPay) {
    const error = new Error(debtCheck.message);
    error.code = 'DEBT_BLOCK';
    error.debts = debtCheck.debts;
    throw error;
  }

  // C-03: todo el ciclo leer-fresco→calcular→escribir corre en UNA transacción,
  // serializado por el mismo advisory lock por contrato que usa el recálculo mensual
  // y payDebt (C-04). A diferencia de payDebt, `amountPaid` no se pierde por lost-update
  // aquí (se recalcula por SUMA de todas las PaymentTransaction, no por incremento), pero
  // sin este lock dos registerPayment concurrentes sobre el mismo contrato disparan cada
  // uno su propio worker de recálculo async (setImmediate(processDirtyRecords)) que puede
  // correr en carrera consigo mismo — se demostró un deadlock real de Postgres (40P01)
  // en ese escenario durante el desarrollo de este fix. La recalculación ahora corre
  // inline, dentro de este mismo lock, en vez de fire-and-forget. El número de recibo
  // (antes por count() fuera de cualquier lock) también queda protegido por este mismo
  // candado. NOTA APARTE (no es un problema de concurrencia, no lo resuelve este fix):
  // el concepto A_FAVOR se repite completo en CADA transacción de un mes con
  // previousBalance>0, incluso pagando en dos cuotas secuenciales sin ninguna carrera de
  // por medio — hallazgo separado, reportado sin modificar.
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext('${recordPre.contractId}'))`);

    // Forzar un recálculo SÍNCRONO antes de leer el record (bug 2026-07-14, caso
    // C01_full_ontime): el lock de arriba solo serializa contra OTRO
    // registerPayment/payDebt/processDirtyRecords que esté corriendo en ESE
    // instante — no garantiza que un recálculo asíncrono pendiente (p.ej. un
    // servicio agregado vía propagateServiceForward, que solo marca
    // needsRecalculation=true y agenda el trabajo con setImmediate) ya haya
    // corrido. Si ese trabajo de fondo todavía no se ejecutó (se demostró que
    // puede no ejecutarse en absoluto), el cobro se calculaba contra
    // servicesTotal/rentAmount desactualizados, cobrando de menos sin ningún
    // error. Recalcular acá, síncrono y dentro del mismo lock, cierra la
    // ventana de raíz sin importar la causa de la desactualización.
    await recalculateMultipleRecords([monthlyRecordId], tx, true);

    // Releer el record YA bajo el lock Y YA recalculado: ningún otro
    // registerPayment/payDebt/recálculo sobre este contrato puede estar a mitad de
    // camino en este punto, y servicesTotal/rentAmount/totalDue están garantizados
    // frescos.
    const record = await tx.monthlyRecord.findUnique({
      where: { id: monthlyRecordId },
      select: RECORD_SELECT,
    });

    if (!record || record.groupId !== groupId) {
      throw new Error('Registro mensual no encontrado');
    }

    const contract = record.contract;

    return registerPaymentCore(tx, { groupId, monthlyRecordId, record, contract, data });
  }, { timeout: 15000 });
};

/**
 * Cuerpo de registerPayment: cálculo de punitorios/conceptos + escrituras.
 * Corre SIEMPRE dentro de la transacción/lock de registerPayment; extraído solo para
 * mantener legible el wrapper de arriba, no para reutilizarse fuera de esa transacción.
 */
const blocked = (message) => Object.assign(new Error(message), { code: 'PAYMENT_BLOCKED' });
const fmtDate = (d) => {
  const x = new Date(d);
  return `${String(x.getUTCDate()).padStart(2, '0')}/${String(x.getUTCMonth() + 1).padStart(2, '0')}/${x.getUTCFullYear()}`;
};

/**
 * Guardas del cobro de un mes (auditoría 2026-10-20). Corren dentro del lock del contrato.
 *
 * 1. Mes con Deuda abierta: se cobra desde Deudas (`payDebt`). Grabarlo acá como ALQUILER no
 *    creaba DebtPayment y el mes y la Deuda quedaban con saldos distintos ($30.000 de
 *    diferencia en la prueba). Sólo lo evitaba la pantalla.
 * 2. Fecha anterior a un pago ya cargado del mismo mes (regla confirmada 2026-10-20: se
 *    bloquea): la mora se calcula desde el último pago, y un pago "del pasado" quedaba con el
 *    tramo mal contado sin aviso.
 * 3. Doble envío: el mismo monto, fecha y mes en los últimos 2 minutos. Dos clicks o dos
 *    operadores grababan los dos pagos y el segundo quedaba como saldo a favor.
 */
const assertPaymentAllowed = async (tx, monthlyRecordId, paymentDateStr, amount) => {
  const openDebt = await tx.debt.findFirst({
    where: { monthlyRecordId, status: { in: ['OPEN', 'PARTIAL'] } },
    select: { periodLabel: true },
  });
  if (openDebt) {
    throw blocked(`${openDebt.periodLabel} ya pasó a deuda: registrá el pago desde Deudas.`);
  }

  const [y, m, d] = String(paymentDateStr).split(/[-T]/).map(Number);
  const newDayUtc = Date.UTC(y, m - 1, d);
  const lastTx = await tx.paymentTransaction.findFirst({
    where: { monthlyRecordId },
    orderBy: [{ paymentDate: 'desc' }, { createdAt: 'desc' }],
    select: { paymentDate: true },
  });
  if (lastTx) {
    const last = new Date(lastTx.paymentDate);
    const lastDayUtc = Date.UTC(last.getUTCFullYear(), last.getUTCMonth(), last.getUTCDate());
    if (newDayUtc < lastDayUtc) {
      throw blocked(
        `La fecha es anterior al último pago de este mes (${fmtDate(last)}). `
        + 'Anulá ese pago y cargalos en orden de fecha.'
      );
    }
  }

  const duplicate = await tx.paymentTransaction.findFirst({
    where: {
      monthlyRecordId,
      amount,
      createdAt: { gte: new Date(Date.now() - 2 * 60 * 1000) },
    },
    select: { paymentDate: true },
  });
  if (duplicate) {
    const dup = new Date(duplicate.paymentDate);
    if (Date.UTC(dup.getUTCFullYear(), dup.getUTCMonth(), dup.getUTCDate()) === newDayUtc) {
      throw blocked('Este pago ya se registró hace un momento (mismo monto y fecha). Revisá el historial antes de cargarlo de nuevo.');
    }
  }
};

const registerPaymentCore = async (tx, { groupId, monthlyRecordId, record, contract, data }) => {
  const {
    paymentDate,
    amount,
    paymentMethod = 'EFECTIVO',
    forgivePunitorios = false,
    generateReceipt = false,
    observations,
  } = data;

  await assertPaymentAllowed(tx, monthlyRecordId, paymentDate, parseFloat(amount));

  // Calculate punitorios for this payment date
  // Payments cover services first, then rent. Punitorios only apply to unpaid rent.
  const holidays = await getHolidaysForYear(record.periodYear);
  const servicesTotal = record.servicesTotal || 0;
  const prevBalance = record.previousBalance || 0;
  // El saldo a favor cuenta como crédito junto con los pagos previos (`alreadyPaid` más
  // abajo). El reparto de esos créditos por concepto se calcula junto con los baldes de
  // servicios/alquiler/IVA, para que el descuento entre una sola vez.

  // Mora YA cobrada en pagos anteriores del mes (conceptos PUNITORIOS). Esa plata no pagó
  // cargos: si después se agregó un servicio o el IVA, no puede imputarse a cubrirlos. Antes
  // `alreadyPaid` la contaba como crédito para servicios/alquiler y el servicio nuevo no se
  // cobraba nunca: el mes quedaba PARTIAL debiendo la mora y el modal proponía $0
  // (auditoría 2026-10-20, Falco Sánchez nov: −$76.302).
  const priorTxs = await tx.paymentTransaction.findMany({
    where: { monthlyRecordId },
    select: { amount: true, punitoryForgiven: true, punitoryPaidByCredit: true, concepts: { select: { type: true, amount: true } } },
  });
  const priorPunitoryPaid = sumPunitoryConcepts(priorTxs);
  // Mora que el saldo a favor ya pagó en el primer pago: ese crédito no cubre cargos.
  const priorCreditPaid = storedCreditPaidPunitory(priorTxs);
  // Lo ya cobrado sale de los RECIBOS, no de `record.amountPaid` (campo derivado que puede
  // estar viejo: caso Dávila jun-2026, un pago completo quedó casi todo como SOBREPAGO).
  const amountPaidSoFar = round2(priorTxs.reduce((s, t) => s + (t.amount || 0), 0));
  const cashOnChargesSoFar = round2(Math.max(amountPaidSoFar - priorPunitoryPaid, 0));

  // Base ÚNICA de punitorios (A-03, utils/punitory.js#computePunitoryBase):
  // - Sin ningún pago real: solo el alquiler.
  // - Con pago parcial: el saldo restante (alquiler + servicios + IVA impago − pagos
  //   reales). La bonificación (servicesTotal negativo) NO reduce la base (clamp a
  //   >=0), igual que antes.
  // El saldo a favor del mes anterior entra como plata del PRIMER pago
  // (`appliedCredit`, caso Biassi 2026-07-30 — ver el docblock de
  // computePunitoryBase). Tiene que pasarse acá también, y no sólo en
  // computeLiveRecordPunitory: si el cobro usara una base distinta de la que
  // después muestra Control Mensual, el mes quedaría con un pendiente que el
  // recibo no explica.
  const ivaForPunitory = record.includeIva ? record.rentAmount * 0.21 : 0;
  // El mes extra post-vencimiento nunca devenga punitorios, ni siquiera sobre los
  // servicios impagos tras un pago parcial (misma regla que computeLiveRecordPunitory,
  // que corta en seco con `isPostExpiry`). Antes este cálculo ni leía el flag.
  const unpaidRentForPunitory = record.isPostExpiry ? 0 : computePunitoryBase({
    rentAmount: record.rentAmount,
    servicesTotal,
    ivaAmount: ivaForPunitory,
    amountPaid: cashOnChargesSoFar,
    appliedCredit: Math.max(prevBalance - (priorCreditPaid || 0), 0),
  });

  // Get last payment date for this record (if partial payment was made).
  // Desempate por `createdAt` (P2): con varios pagos el MISMO día, el "último" tiene que ser el
  // último cargado — el que dejó `record.punitoryAmount` congelado — igual que
  // `assertPaymentAllowed`. Ordenando sólo por fecha, Postgres devolvía cualquiera de ellos.
  const lastTransaction = await tx.paymentTransaction.findFirst({
    where: { monthlyRecordId },
    orderBy: [{ paymentDate: 'desc' }, { createdAt: 'desc' }],
    select: {
      paymentDate: true,
      punitoryForgiven: true,
      concepts: { select: { type: true, amount: true } },
    },
  });

  // Punitorios congelados IMPAGOS = congelado del último pago MENOS lo que ese pago
  // imputó realmente a punitorios (concepto PUNITORIOS). Antes se estimaba por orden de
  // imputación sobre el total pagado, lo que fallaba cuando un pago de deuda cubrió SOLO
  // punitorios (caso Etica S.A.: se volvían a cobrar/etiquetar punitorios ya pagados).
  const frozenPunitory = record.punitoryAmount || 0;
  const lastTxPunitoryPaid = (lastTransaction?.concepts || [])
    .filter((c) => c.type === 'PUNITORIOS')
    .reduce((s, c) => s + c.amount, 0);
  // La mora que el saldo a favor ya pagó en el primer pago tampoco está impaga (caso
  // Yocsina, ver `creditPaidFrozenPunitory`).
  const txCount = await tx.paymentTransaction.count({ where: { monthlyRecordId } });
  const creditPaidPunitory = priorCreditPaid !== null ? 0 : creditPaidFrozenPunitory({
    txCount,
    frozenPunitory,
    lastTxPunitoryPaid,
    appliedCredit: prevBalance,
    amountPaid: amountPaidSoFar,
    rentAmount: record.rentAmount,
    servicesTotal,
    ivaAmount: ivaForPunitory,
  });
  let unpaidFrozenPunitory = (lastTransaction?.punitoryForgiven || record.isPostExpiry)
    ? 0
    : Math.max(frozenPunitory - lastTxPunitoryPaid - creditPaidPunitory, 0);

  // Bug (2026-07-14): esta base (unpaidRentForPunitory) da 0 en cuanto el
  // alquiler+servicios+IVA queda cubierto, aunque siga habiendo punitorio
  // congelado impago (unpaidFrozenPunitory > 0) — calculatePunitoryV2 devuelve
  // $0 con base 0 y ese punitorio pendiente dejaba de generar interés nuevo.
  // Mismo criterio que computeLiveRecordPunitory (utils/punitory.js, ya
  // corregido) y calculateDebtPunitory: una vez agotada la base de
  // alquiler/servicios, los punitorios NUEVOS se calculan COMPUESTOS sobre el
  // saldo de punitorio pendiente (regla confirmada 2026-07-14, ver memoria
  // punitory-base-rule). Sin esto, un pago que cubre exactamente el total
  // compuesto quedaba mal imputado: la porción de interés nuevo se etiquetaba
  // como SOBREPAGO ("a favor") en vez de PUNITORIOS, generando un saldo a
  // favor falso (caso C07_multi_same_month).
  const punitoryCalcBase = unpaidRentForPunitory > 0 ? unpaidRentForPunitory : unpaidFrozenPunitory;
  let punitory = punitoryCalcBase > 0
    ? calculatePunitoryV2(
        paymentDate,
        record.periodMonth,
        record.periodYear,
        punitoryCalcBase,
        contract.punitoryStartDay,
        contract.punitoryGraceDay,
        contract.punitoryPercent,
        holidays,
        lastTransaction?.paymentDate || null
      )
    : { amount: 0, days: 0 };

  // Primer pago de un mes con saldo a favor TARDÍO: la mora sale de la misma función que muestra
  // Control Mensual y el modal (caso Airaldi, dic-2026: acá daba $0, el pago de la mora se
  // guardaba como SOBREPAGO y Enero heredaba $109.189 que no existían).
  let punitoryPaidByCredit = null;
  if (priorTxs.length === 0 && prevBalance > 0) {
    const live = computeLiveRecordPunitory(
      { ...record, transactions: [], amountPaid: 0, creditDate: await previousRecordCreditDate(record, tx) },
      contract, holidays, { isFullyPaid: false, calculationDate: paymentDate },
    );
    if (live.creditoTardio) {
      punitoryPaidByCredit = live.creditPaidPunitory;
      unpaidFrozenPunitory = live.unpaidFrozenPunitory;
      punitory = { amount: live.newPunitory, days: live.days };
    }
  }

  const punitoryAmount = forgivePunitorios ? 0 : round2(unpaidFrozenPunitory + punitory.amount);

  // Build transaction concepts breakdown.
  // Los conceptos reflejan QUÉ pagó ESTA transacción, con montos REALES por concepto
  // (cada servicio con su monto, alquiler real, punitorios), congelados al momento del pago.
  // Orden de imputación: los créditos previos (saldo a favor + pagos anteriores) cubren
  // servicios → alquiler → punitorios; luego ESTE pago cubre lo que reste en ese mismo orden.
  const concepts = [];
  const paymentAmount = parseFloat(amount);
  // P1 (auditoría 2026-12-04): cuánto falta de cada concepto sale de los CONCEPTOS REALES de
  // los recibos anteriores (`computeCoverage`, fuente única compartida con la Deuda), no de
  // re-repartir el efectivo total en cascada contra los cargos ACTUALES. Si entre un pago y el
  // siguiente se cargaba un servicio, el re-reparto suponía que la plata vieja había ido a ese
  // servicio y el pago nuevo se etiquetaba ALQUILER (Tapia mar-2026: la cochera; Ciuro
  // ago-2026: $27.310 de alquiler de más y $164.070 de expensas de menos).
  //
  // Mismas convenciones que antes: el descuento se imputa contra el alquiler (después IVA,
  // después servicios); lo pagado de más en un concepto (servicio que bajó o se borró) y los
  // SOBREPAGO anteriores cubren lo que falta en orden servicios → alquiler → IVA.
  const coverage = computeCoverage(record, priorTxs, { iva: ivaForPunitory });
  const rem = coverage.remaining;
  // El saldo a favor del mes anterior es plata del PRIMER pago (regla Biassi): cubre en el
  // mismo orden, sin la mora que ya pagó el crédito (`creditPaidPunitory`).
  applyCascade(rem, round2(Math.max(prevBalance - creditPaidPunitory - (priorCreditPaid || 0) - (punitoryPaidByCredit || 0), 0)));
  const remainingServicesOwed = round2(rem.services.reduce((acc, x) => acc + x.amount, 0));
  const remainingRentOwed = rem.rent;
  const remainingIvaOwed = rem.iva;
  const remainingPunitoryOwed = round2(Math.max(punitoryAmount, 0)); // ya neto de créditos/frozen

  // Cuánto de ESTE pago se imputa a cada concepto (servicios → alquiler → IVA → punitorios → excedente)
  const servicesPay = round2(Math.min(remainingServicesOwed, paymentAmount));
  const rentPay = round2(Math.min(remainingRentOwed, paymentAmount - servicesPay));
  const ivaPay = round2(Math.min(remainingIvaOwed, paymentAmount - servicesPay - rentPay));
  const punitoryPay = round2(Math.min(remainingPunitoryOwed, paymentAmount - servicesPay - rentPay - ivaPay));
  const overpay = round2(Math.max(paymentAmount - servicesPay - rentPay - ivaPay - punitoryPay, 0));

  // 1. Saldo a favor del mes anterior (crédito). `prevBalance` (record.previousBalance)
  // es fijo para todo el mes — no se decrementa pago a pago — así que sin este guard
  // CADA transacción del mes volvía a mostrar el descuento completo, aunque un pago
  // anterior de ESE MISMO mes ya lo hubiera aplicado (C-08, confirmado por el usuario
  // 2026-07-11: reproducido con pagos 100% secuenciales, no es un bug de concurrencia).
  // `amountPaidSoFar > 0` ⟺ ya hubo un pago previo este mes ⟺ (bajo esta misma lógica,
  // aplicada en ESE pago anterior) el crédito ya se mostró aplicado una vez.
  if (prevBalance > 0) {
    if (amountPaidSoFar > 0) {
      concepts.push({
        type: 'A_FAVOR',
        amount: 0,
        description: `Saldo a favor del mes anterior ($${round2(prevBalance)}): ya utilizado en un pago anterior de este mes`,
      });
    } else {
      concepts.push({
        type: 'A_FAVOR',
        amount: -prevBalance,
        description: 'Saldo a favor del mes anterior',
      });
    }
  }

  // 2. Servicios: cada servicio con su monto REAL, secuencialmente, hasta agotar lo que
  //    este pago destina a servicios. Los descuentos/bonificaciones se muestran como
  //    líneas negativas (reducen el neto), igual que en el formulario de pago.
  if (servicesPay > 0) {
    let svcBudget = servicesPay;
    for (const sv of rem.services) {
      if (sv.amount > 0 && svcBudget > 0) {
        const pay = round2(Math.min(sv.amount, svcBudget));
        concepts.push({ type: sv.name, amount: pay, description: formatServiceLabel(sv.service) });
        svcBudget = round2(svcBudget - pay);
      }
    }
  }

  // 2b. Descuentos / bonificaciones: línea informativa en negativo. Ya NO consumen el
  //     presupuesto de servicios (se imputan contra el alquiler, ver `rentOwedNet` arriba),
  //     pero tienen que verse en el recibo: antes, cuando el descuento superaba a los
  //     servicios, `servicesPay` daba 0 y el descuento no aparecía en ningún lado.
  if (servicesPay > 0 || rentPay > 0) {
    for (const s of record.services) {
      const cat = s.conceptType?.category;
      if (cat !== 'DESCUENTO' && cat !== 'BONIFICACION') continue;
      concepts.push({
        type: s.conceptType?.name || 'DESCUENTO',
        amount: -Math.abs(s.amount),
        description: formatServiceLabel(s),
      });
    }
  }

  // 3. Alquiler (lo que este pago destina al alquiler)
  if (rentPay > 0) {
    const isMultaRescision = (() => {
      const rescindedAt = record.contract?.rescindedAt;
      if (!rescindedAt) return false;
      const rescDate = new Date(rescindedAt);
      let pm = rescDate.getMonth() + 2;
      let py = rescDate.getFullYear();
      if (pm > 12) { pm = 1; py++; }
      return record.periodMonth === pm && record.periodYear === py;
    })();
    const isPartialRent = rentPay < remainingRentOwed;
    concepts.push({
      type: isMultaRescision ? 'MULTA_RESCISION' : 'ALQUILER',
      amount: rentPay,
      description: isMultaRescision
        ? `Multa Rescisión mes ${contractMonthOfRecord(record)}${isPartialRent ? ' (pago parcial)' : ''}`
        : `Alquiler mes ${contractMonthOfRecord(record)}${isPartialRent ? ' (pago parcial)' : ''}`,
    });
  }

  // 3b. IVA (21% del alquiler, contratos con pagaIva)
  if (ivaPay > 0) {
    concepts.push({
      type: 'IVA',
      amount: ivaPay,
      description: 'IVA 21% sobre alquiler',
    });
  }

  // 4. Punitorios (lo que este pago destina a punitorios)
  if (punitoryPay > 0) {
    // Si los nuevos punitorios son 0 días pero hay acumulados (frozen), mostrar los días originales del record
    const diasPunitorios = punitory.days > 0 ? punitory.days : (unpaidFrozenPunitory > 0 ? (record.punitoryDays || 0) : 0);
    concepts.push({
      type: 'PUNITORIOS',
      amount: punitoryPay,
      description: `${diasPunitorios} día(s) de atraso${forgivePunitorios ? ' (condonados)' : ''}`,
    });
  }

  // 5. Excedente (pago mayor al total adeudado → a favor del próximo mes)
  if (overpay > 0.01) {
    concepts.push({
      type: 'SOBREPAGO',
      amount: overpay,
      description: 'Pago en exceso (a favor próximo mes)',
    });
  }

  // Generate receipt number if needed (A-15). Uses a monotonic per-group counter
  // (ReceiptSequence) instead of `count()`: a deleted transaction no longer frees up
  // its number for reuse, and `receiptNumber` is @@unique([groupId, receiptNumber])
  // in the schema as a hard backstop. The increment runs under the SAME lock/
  // transaction as the rest of registerPayment (pg_advisory_xact_lock per contrato),
  // so concurrent payments on the same contract can't race for the same number either.
  let receiptNumber = null;
  if (generateReceipt || paymentMethod === 'EFECTIVO') {
    receiptNumber = await nextReceiptNumber(tx, groupId);
  }

  const transaction = await tx.paymentTransaction.create({
    data: {
      groupId,
      monthlyRecordId,
      paymentDate: (() => {
        // Parse yyyy-mm-dd as local date to avoid timezone shift
        const [y, m, d] = String(paymentDate).split(/[-T]/);
        return new Date(parseInt(y), parseInt(m) - 1, parseInt(d), 12, 0, 0);
      })(),
      amount: parseFloat(amount),
      paymentMethod,
      punitoryAmount,
      punitoryForgiven: forgivePunitorios,
      punitoryPaidByCredit,
      receiptGenerated: !!receiptNumber,
      receiptNumber,
      observations,
      concepts: {
        create: concepts,
      },
    },
    include: {
      concepts: true,
    },
  });

  // Update the monthly record's punitory info
  await tx.monthlyRecord.update({
    where: { id: monthlyRecordId },
    data: {
      punitoryAmount,
      // Si este pago no acumula días nuevos pero sigue habiendo punitorios
      // (frozen/acumulados), preservar los días que ya tenía el record en lugar
      // de pisarlos con 0 (si no, el recibo mostraría "Punitorios (0 días)").
      punitoryDays: forgivePunitorios
        ? 0
        : (punitory.days > 0 ? punitory.days : (record.punitoryDays || 0)),
      punitoryForgiven: forgivePunitorios,
    },
  });

  // Recalcular el MonthlyRecord INLINE, dentro de la MISMA transacción/lock (en vez de
  // encolar el recálculo async de siempre — mismo razonamiento que en payDebt, C-04).
  await recalculateMultipleRecords([monthlyRecordId], tx, true);
  const updatedRecord = await tx.monthlyRecord.findUnique({
    where: { id: monthlyRecordId },
    include: {
      services: {
        include: {
          conceptType: { select: { id: true, name: true, label: true, category: true } },
        },
      },
      transactions: {
        include: { concepts: true },
        orderBy: { createdAt: 'asc' },
      },
    },
  });

  return { transaction, monthlyRecord: updatedRecord };
};

/**
 * Calculate punitory preview for a given date (for the form)
 */
const calculatePunitoryPreview = async (monthlyRecordId, paymentDate, groupId = null) => {
  const record = await prisma.monthlyRecord.findUnique({
    where: { id: monthlyRecordId },
    select: {
      id: true, groupId: true, contractId: true, monthNumber: true, periodMonth: true, periodYear: true, rentAmount: true,
      servicesTotal: true, previousBalance: true, amountPaid: true,
      punitoryAmount: true, punitoryDays: true, status: true, includeIva: true,
      isPostExpiry: true,
      contract: {
        select: {
          punitoryStartDay: true, punitoryGraceDay: true, punitoryPercent: true,
        },
      },
      // TODAS las transacciones (antes `take: 1`): `creditPaidFrozenPunitory` necesita saber
      // cuántos pagos tiene el mes — con una sola a la vista creía siempre que era el primero
      // y el preview anticipaba menos mora que el cobro real.
      transactions: {
        orderBy: [{ paymentDate: 'desc' }, { createdAt: 'desc' }],
        select: {
          paymentDate: true,
          amount: true,
          punitoryForgiven: true,
          punitoryPaidByCredit: true,
          concepts: { select: { type: true, amount: true } },
        },
      },
    },
  });

  if (!record) throw new Error('Registro no encontrado');
  if (groupId && record.groupId !== groupId) return null;

  const holidays = await getHolidaysForYear(record.periodYear);

  // Payments cover services first, then rent. Punitorios only on unpaid rent.
  const amountPaid = record.amountPaid || 0;
  const servicesTotal = record.servicesTotal || 0;
  const prevBalance = record.previousBalance || 0;
  // previousBalance (a favor) acts as an extra credit alongside actual payments
  const totalCredits = amountPaid + prevBalance;
  const paidTowardRent = round2(Math.max(totalCredits - servicesTotal, 0));
  const unpaidRent = round2(Math.max(record.rentAmount - paidTowardRent, 0));

  // Base ÚNICA de punitorios (A-03, utils/punitory.js#computePunitoryBase). El saldo
  // a favor del mes anterior cuenta como plata del primer pago (`appliedCredit`); la
  // bonificación no reduce la base (clamp a >=0). Mismos argumentos que el cobro real
  // en registerPaymentCore: el preview del formulario tiene que anticipar exactamente
  // el punitorio que se va a cobrar.
  const ivaForPunitory = record.includeIva ? record.rentAmount * 0.21 : 0;
  // Mes extra post-vencimiento: sin base de punitorios (mismo criterio que el cobro).
  // `computeLiveRecordPunitory` de abajo ya corta con `record.isPostExpiry`, que antes no
  // se seleccionaba: el modal mostraba mora sobre el alquiler (caso Alem 960, sep-2026).
  // Misma base que el cobro: la mora ya cobrada no cubre cargos (ver registerPaymentCore).
  const unpaidRentForPunitory = record.isPostExpiry ? 0 : computePunitoryBase({
    rentAmount: record.rentAmount,
    servicesTotal,
    ivaAmount: ivaForPunitory,
    amountPaid: Math.max(amountPaid - sumPunitoryConcepts(record.transactions || []), 0),
    appliedCredit: Math.max(prevBalance - (storedCreditPaidPunitory(record.transactions) || 0), 0),
  });

  // FUENTE ÚNICA: computeLiveRecordPunitory espera transactions ordenadas asc (último al final).
  // La query ordena desc ([0] = más reciente), así que invertimos una copia para la función.
  const txsAsc = [...record.transactions].reverse();
  // `creditDate`: igual que Control Mensual; sin ella el saldo a favor parecía estar desde el día 1.
  const creditDate = txsAsc.length === 0 && prevBalance > 0 ? await previousRecordCreditDate(record) : null;
  const recordForPreview = { ...record, transactions: txsAsc, creditDate };
  const livePun = computeLiveRecordPunitory(recordForPreview, record.contract, holidays, {
    isFullyPaid: record.status === 'COMPLETE',
    calculationDate: paymentDate, // fecha de PAGO elegida en el formulario (no "hoy")
  });

  const lastTx = record.transactions[0] || null;

  return {
    days: livePun.days,
    graceDate: livePun.graceDate || null,
    fromDate: livePun.fromDate || null,
    toDate: livePun.toDate || null,
    newPunitory: livePun.newPunitory,
    accumulatedPunitory: livePun.unpaidFrozenPunitory,
    // Lo ADEUDADO. `livePun.amount` devuelve la mora ya cobrada cuando no queda nada impago: sumada
    // a `punitoryPaidSoFar`, el modal volvía a pedirla (mes pagado al que se le agrega un servicio).
    amount: record.status === 'COMPLETE' ? 0 : round2((livePun.unpaidFrozenPunitory || 0) + (livePun.newPunitory || 0)),
    baseRent: record.rentAmount,
    unpaidRent,
    unpaidRentForPunitory,
    punitoryPercent: record.contract.punitoryPercent,
    punitoryStartDay: record.contract.punitoryStartDay,
    punitoryGraceDay: record.contract.punitoryGraceDay,
    lastPaymentDate: lastTx?.paymentDate || null,
    lastPaymentAmount: lastTx?.amount || null,
    amountPaid: record.amountPaid,
    // Mora YA cobrada este mes (conceptos PUNITORIOS + la que pagó el saldo a favor). El modal
    // la necesita para proponer el monto: `amountPaid` la incluye, y restarla como si hubiera
    // pagado cargos proponía de menos justo ese monto (auditoría 2026-10-20).
    punitoryPaidSoFar: round2(sumPunitoryConcepts(record.transactions || []) + (livePun.creditPaidPunitory || 0)),
    // La parte que pagó el saldo a favor, y el día en que entró si fue después del vencimiento.
    punitoryPaidWithCredit: livePun.creditPaidPunitory || 0,
    lateCreditDate: livePun.creditoTardio ? creditDate : null,
    status: record.status,
  };
};

/**
 * Get payment history with filters
 */
const getPaymentHistory = async (groupId, filters = {}) => {
  const { monthlyRecordId, contractId, month, year, paymentMethod, tenantId, categoryId, search, limit, offset = 0 } = filters;

  const where = { groupId };

  // Pestaña Pagos = lo que ENTRÓ en el mes: filtro por FECHA DE PAGO (2026-12-04, pedido del
  // usuario). La Liquidación difiere sólo en los pagos adelantados, que pasan al mes que pagan
  // (`mesLiquidacion`, 2026-12-16); acá siguen por fecha para cuadrar caja. Antes filtraba por el mes
  // al que se imputaba el pago: un pago de marzo de una deuda de enero aparecía en enero.
  //
  // Con `monthlyRecordId` (Historial de Pagos de un mes en Control Mensual) van TODOS los pagos de
  // ese mes, sin importar cuándo se hicieron: por fecha, el pago del 14/12 de Noviembre no se
  // listaba ni se podía anular desde ahí (caso Azpeitia nov-2026).
  if (monthlyRecordId) {
    where.monthlyRecordId = monthlyRecordId;
  } else if (month && year) {
    const { monthRange } = require('./liquidacionPorFecha');
    where.paymentDate = monthRange(parseInt(month), parseInt(year));
  } else if (year) {
    where.paymentDate = { gte: new Date(parseInt(year), 0, 1), lte: new Date(parseInt(year), 11, 31, 23, 59, 59, 999) };
  }
  const contract = {};
  if (tenantId) contract.OR = [{ tenantId }, { contractTenants: { some: { tenantId } } }];
  if (categoryId) contract.property = { categoryId };
  if (contractId || Object.keys(contract).length) {
    where.monthlyRecord = {
      ...(contractId ? { contractId } : {}),
      ...(Object.keys(contract).length ? { contract } : {}),
    };
  }
  if (paymentMethod) {
    where.paymentMethod = paymentMethod;
  }
  if (search) {
    where.OR = [
      { monthlyRecord: { contract: { tenant: { name: { contains: search, mode: 'insensitive' } } } } },
      { monthlyRecord: { contract: { contractTenants: { some: { tenant: { name: { contains: search, mode: 'insensitive' } } } } } } },
      { monthlyRecord: { contract: { property: { address: { contains: search, mode: 'insensitive' } } } } },
      { receiptNumber: { contains: search, mode: 'insensitive' } },
    ];
  }

  // Sin tope cuando se pide un mes (antes cortaba en 50 y el "Total cobrado" de la pantalla
  // sumaba sólo esas 50 filas). Con `limit` explícito se pagina como siempre.
  const take = limit != null ? parseInt(limit) : (monthlyRecordId || (month && year) ? undefined : 50);
  const [transactions, total, sum] = await Promise.all([
    prisma.paymentTransaction.findMany({
      where,
      include: {
        concepts: { orderBy: { createdAt: 'asc' } },
        monthlyRecord: {
          include: {
            contract: {
              include: {
                tenant: { select: { id: true, name: true, dni: true } },
                contractTenants: { include: { tenant: { select: { id: true, name: true, dni: true } } }, orderBy: { isPrimary: 'desc' } },
                property: {
                  select: {
                    id: true,
                    address: true,
                    category: { select: { id: true, name: true, color: true } },
                  },
                },
              },
            },
          },
        },
      },
      orderBy: [{ paymentDate: 'desc' }, { createdAt: 'desc' }],
      ...(take != null ? { take } : {}),
      skip: parseInt(offset),
    }),
    prisma.paymentTransaction.count({ where }),
    prisma.paymentTransaction.aggregate({ where, _sum: { amount: true } }),
  ]);

  // Total cobrado de TODO el filtro (no sólo de la página): el mismo número que la Liquidación.
  return { transactions, total, totalAmount: round2(sum._sum.amount || 0) };
};

/**
 * Get a single transaction by ID
 */
const getTransactionById = async (groupId, id) => {
  const transaction = await prisma.paymentTransaction.findUnique({
    where: { id },
    include: {
      concepts: { orderBy: { createdAt: 'asc' } },
      monthlyRecord: {
        include: {
          contract: {
            include: {
              tenant: { select: { id: true, name: true, dni: true } },
              property: {
                select: {
                  id: true,
                  address: true,
                  category: { select: { id: true, name: true, color: true } },
                },
              },
            },
          },
          services: {
            include: {
              conceptType: { select: { id: true, name: true, label: true, category: true } },
            },
          },
        },
      },
    },
  });

  if (!transaction || transaction.groupId !== groupId) return null;
  return transaction;
};

/**
 * Delete a transaction and recalculate the monthly record.
 * Also handles deletion of associated DebtPayment if it exists.
 */
const deleteTransaction = async (groupId, id) => {
  const transaction = await prisma.paymentTransaction.findUnique({
    where: { id },
    include: {
      monthlyRecord: {
        select: {
          id: true, contractId: true,
        },
      },
    },
  });

  if (!transaction || transaction.groupId !== groupId) {
    return null;
  }

  const contractId = transaction.monthlyRecord.contractId;
  let needsDebtRecalculation = false;
  let debtId = null;

  // C-05: cancelar el DebtPayment vinculado (si existe) y borrar la PaymentTransaction
  // corren en UNA transacción con el mismo advisory lock por contrato que C-03/C-04. Antes,
  // si cancelDebtPayment lanzaba (p. ej. el pago no era el último, regla LIFO), el error se
  // tragaba en un catch vacío y la transacción se borraba igual — dejando el DebtPayment
  // vivo con plata inexistente (deuda "cobrada" de más). Ahora, si cancelDebtPayment falla,
  // se aborta TODO (Prisma revierte la transacción: nada se borra) y el error se propaga.
  const { cancelDebtPayment } = require('./debtService');

  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext('${contractId}'))`);

    // Releer la deuda YA bajo el lock.
    const debt = await tx.debt.findUnique({
      where: { monthlyRecordId: transaction.monthlyRecord.id },
      include: { payments: { orderBy: { createdAt: 'asc' } } },
    });

    if (debt) {
      debtId = debt.id;
      // Bug (2026-07-16): esta rama solo cubría "la deuda tiene DebtPayments pero
      // ninguno matchea" (needsDebtRecalculation dentro del if). Si la deuda NUNCA
      // tuvo pagos propios (debt.payments.length === 0) — caso típico: la
      // transacción borrada es la que quedó registrada en `previousRecordPayment`
      // al cerrar el mes, antes de que existiera la deuda — no se tomaba NINGUNA
      // rama, y `previousRecordPayment`/`unpaidRentAmount`/`currentTotal` de la
      // deuda quedaban congelados con el pago que se acaba de borrar. Ahora
      // `needsDebtRecalculation` se decide fuera del length-check: solo se
      // saltea cuando `cancelDebtPayment` ya se encargó de un DebtPayment real.
      let matchingDebtPayment = null;
      if (debt.payments.length > 0) {
        // Sólo una transacción POSTERIOR a la deuda puede ser el espejo de un pago de deuda
        // (las previas al cierre son pagos del mes). Con dos pagos iguales el mismo día se
        // toma el más nuevo (LIFO): antes se tomaba el primero, LIFO lo rechazaba y no se
        // podía anular el último pago (auditoría 2026-10-20).
        const isMirror = new Date(transaction.createdAt) >= new Date(debt.createdAt);
        const candidates = isMirror ? debt.payments.filter((p) => {
          const txDate = new Date(transaction.paymentDate);
          const pDate = new Date(p.paymentDate);
          const sameDate = txDate.toDateString() === pDate.toDateString();
          const sameAmount = Math.abs(p.amount - transaction.amount) < 0.01;
          return sameDate && sameAmount;
        }) : [];
        matchingDebtPayment = candidates.length > 0 ? candidates[candidates.length - 1] : null;

        if (matchingDebtPayment) {
          // Si esto lanza, la excepción propaga y Prisma revierte toda la transacción:
          // el PaymentTransaction NO se borra.
          // `id`: la PaymentTransaction que este camino borra MÁS ABAJO. cancelDebtPayment
          // necesita saberlo para no contarla entre "las que quedan" al reconstruir el
          // ancla de punitorios (caso Ponce, junio 2026).
          await cancelDebtPayment(debt.id, matchingDebtPayment.id, true, tx, id);
        }
      }
      if (!matchingDebtPayment) {
        // Pago PREVIO al cierre de una deuda que ya tiene pagos propios: `payDebt` devengó la
        // mora de cada pago contando con esta plata, y no hay forma exacta de reconstruirla
        // sin rehacer esos pagos (la prueba de la auditoría 2026-10-20 perdía ~$8.450 de mora;
        // antes de eso la deuda directamente BAJABA ~$48.000). Mismo criterio LIFO que los
        // pagos de deuda: primero se anulan los de la deuda, después éste.
        if (debt.payments.length > 0) {
          throw Object.assign(
            new Error('Este pago es anterior al cierre del mes y la deuda ya tiene pagos. Anulá primero los pagos de la deuda (desde el más reciente) y después este.'),
            { code: 'PAYMENT_BLOCKED' },
          );
        }
        needsDebtRecalculation = true;
      }
    }

    await tx.paymentTransaction.delete({ where: { id } });

    // Pago PREVIO al cierre borrado: la deuda se recalcula dentro del mismo lock y ANTES de
    // recalcular el mes, para que el mes lea la deuda ya corregida. Antes corría afuera, después
    // del commit, con un catch que se tragaba el error: si fallaba, la deuda quedaba con el pago
    // borrado adentro y nadie se enteraba.
    if (debtId && needsDebtRecalculation) {
      const { recalculateDebtFromMonthlyRecord } = require('./debtService');
      await recalculateDebtFromMonthlyRecord(debtId, transaction.monthlyRecord.id, tx);
    }

    await recalculateMultipleRecords([transaction.monthlyRecord.id], tx, true);
  }, { timeout: 30000 });

  // Anular el pago de un mes que estaba saldado cuando se cerró lo deja debiendo SIN Deuda
  // (el cierre ya pasó): se pasa a Deuda ahora (ver `unclosedMonths.js`).
  // La anulación ya se confirmó: un error acá no puede volverla un 500. Si falla, el mes igual
  // aparece en el cobro (lectura) y lo pasa a Deuda el próximo cobro o cierre.
  try {
    await ensureDebtsForContractChain(groupId, contractId);
  } catch (error) {
    console.error('[deleteTransaction] no se pudo pasar a deuda un mes sin cerrar:', error);
  }

  return transaction;
};

module.exports = {
  nextReceiptNumber,
  registerPayment,
  calculatePunitoryPreview,
  getPaymentHistory,
  getTransactionById,
  deleteTransaction,
};
