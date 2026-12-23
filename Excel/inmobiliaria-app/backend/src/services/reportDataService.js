// Report Data Service - Prisma queries for all report types
const { numeroATexto, sumPunitoryConcepts } = require('../utils/helpers');
const { round2, diffCalendarDays, storedCreditPaidPunitory } = require('../utils/punitory');
const { MONTH_NAMES } = require('../utils/constants');
const { formatServiceLabel } = require('../utils/serviceLabel');
// A-25: "hoy" del negocio en ART, TZ-inmune (ver dateUtils.js). El servidor
// corre sin TZ configurada (= UTC); usar `new Date()` crudo como "hoy" en un
// cálculo de punitorios cuenta un día de más entre las 21:00 y las 23:59 ART.
const { getTodayLocalString, getTodayLocalDate } = require('../utils/dateUtils');
const { contractMonthOfRecord } = require('../utils/contractMonth');

const prisma = require('../lib/prisma');

// Helper: get tenant name(s) from contract (supports multi-tenant and PROPIETARIO)
const getTenantsName = (contract) => {
  if (contract.contractType === 'PROPIETARIO') {
    return contract.property?.owner?.name || 'Propietario';
  }
  if (contract.contractTenants && contract.contractTenants.length > 0) {
    return contract.contractTenants.map((ct) => ct.tenant.name).join(' / ');
  }
  return contract.tenant?.name || 'Sin inquilino';
};

// Helper: get tenant data from contract (primary tenant)
const getPrimaryTenant = (contract) => {
  if (contract.contractTenants && contract.contractTenants.length > 0) {
    return contract.contractTenants[0].tenant;
  }
  return contract.tenant || null;
};

// Agrupa transacciones por fecha calendario: varios pagos el mismo día (p.ej.
// de distintos meses de origen, cancelando deudas viejas + el mes actual en un
// solo cobro) aparecen como UN solo renglón sumado, no uno por transacción
// (AUDITORIA_CONTROL_LIQUIDACION_2026-07.md, punto 5).
// TRANSFERENCIA nunca se agrupa (cada transferencia queda en su propia fila,
// sea o no el mismo día) — EFECTIVO sí se agrupa por mismo día, como antes.
// Efectivo y transferencia nunca se mezclan en una misma fila.
const groupTransaccionesByFecha = (txList) => {
  const grouped = [];
  const byKey = new Map();
  for (const t of txList) {
    if (t.metodo === 'TRANSFERENCIA') {
      grouped.push({ fecha: t.fecha, monto: round2(t.monto), metodo: t.metodo, inquilino: t.inquilino, propiedad: t.propiedad, conceptos: [...t.conceptos] });
      continue;
    }
    const key = `${t.metodo}|${new Date(t.fecha).toDateString()}`;
    let row = byKey.get(key);
    if (!row) {
      row = { fecha: t.fecha, monto: 0, metodo: t.metodo, inquilino: t.inquilino, propiedad: t.propiedad, conceptos: [] };
      byKey.set(key, row);
      grouped.push(row);
    }
    row.monto = round2(row.monto + t.monto);
    row.conceptos.push(...t.conceptos);
  }
  return grouped.sort((a, b) => new Date(a.fecha) - new Date(b.fecha));
};

// Detecta si el contrato tuvo un ajuste de alquiler REAL (no el ajuste INICIAL)
// en un mes de contrato dado (`monthNumber`, no calendario) — usado para el
// sufijo "Ajuste de X%" en el label de Alquiler, compartido por las 3
// secciones del reporte de Liquidación (mes actual, deudas acumuladas, deudas
// pagadas).
const findAjusteForMonth = (rentHistory, monthNumber) =>
  (rentHistory || []).find(
    (h) => h.effectiveFromMonth === monthNumber && h.reason !== 'INICIAL' && h.adjustmentPercent != null
  );

/**
 * Punitorios y total PENDIENTE de una deuda EN VIVO (a hoy), vía calculateDebtPunitory
 * (incluye interés compuesto). Para reportes que mostraban el valor congelado guardado.
 *  - punitorios = acumulado impago + nuevos en vivo (o accumulated si está PAID)
 *  - pendiente  = saldo base restante (neto del crédito) + punitorios
 * `preloaded` = preloadDebtDependencies(debts) para evitar N+1 cuando hay muchas deudas.
 */
const liveDebtFigures = async (debt, preloaded = null) => {
  if (!debt) return { punitorios: 0, punitoriosPendientes: 0, pendiente: 0, alquiler: 0, servicios: 0 };
  const debtService = require('./debtService');
  // A-25: día ART correcto (string, TZ-inmune), no `new Date()` crudo del proceso.
  const liveDebt = await debtService.computeLiveDebtTotal(debt, getTodayLocalString(), preloaded);
  return {
    punitorios: liveDebt.liveAccumulatedPunitory || 0,
    // Punitorios TOTALES todavía impagos: el acumulado congelado de antes del
    // último pago (unpaidAccumulatedPunitory) + lo nuevo devengado desde
    // entonces (liveAccumulatedPunitory). `punitorios` de arriba solo trae la
    // segunda parte — se mantiene sin tocar por los demás reportes que ya lo
    // usan así; este campo nuevo es el que suma correctamente contra `pendiente`.
    punitoriosPendientes: round2((liveDebt.unpaidAccumulatedPunitory || 0) + (liveDebt.liveAccumulatedPunitory || 0)),
    pendiente: liveDebt.liveCurrentTotal || 0,
    // Desglose alquiler/servicios pendientes (para "Deudas Acumuladas" itemizado).
    alquiler: liveDebt.remainingRent || 0,
    servicios: liveDebt.remainingServices || 0,
  };
};

// ============================================
// EMPRESA DATA HELPER
// ============================================

/**
 * Fetches company data from Group settings with fallback defaults
 */
const getEmpresaData = async (groupId) => {
  const group = await prisma.group.findUnique({
    where: { id: groupId },
    select: {
      name: true,
      currency: true,
      companyName: true,
      address: true,
      phone: true,
      email: true,
      cuit: true,
      localidad: true,
      logo: true,
      ingBrutos: true,
      fechaInicioAct: true,
      ivaCondicion: true,
      subtitulo: true,
      bankName: true,
      bankHolder: true,
      bankCuit: true,
      bankAccountType: true,
      bankAccountNumber: true,
      bankCbu: true,
      bankAlias: true,
    },
  });

  return {
    nombre: group?.companyName || group?.name || 'Inmobiliaria',
    subtitulo: group?.subtitulo || '',
    direccion: group?.address || '',
    ciudad: group?.localidad || '',
    telefono: group?.phone || '',
    email: group?.email || '',
    cuit: group?.cuit || '',
    ingBrutos: group?.ingBrutos || '',
    fechaInicioAct: group?.fechaInicioAct || '',
    ivaCondicion: group?.ivaCondicion || '',
    logo: group?.logo || null,
    currency: group?.currency || 'ARS',
    banco: {
      nombre: group?.bankName || '',
      titular: group?.bankHolder || '',
      cuit: group?.bankCuit || '',
      tipoCuenta: group?.bankAccountType || '',
      numeroCuenta: group?.bankAccountNumber || '',
      cbu: group?.bankCbu || '',
      alias: group?.bankAlias || '',
    },
  };
};

// Helper: resolve bank data from property beneficiary, owner beneficiary, or owner itself
const resolveOwnerBank = (owner, property) => {
  // Priority: 1. Property specific beneficiary, 2. Owner default beneficiary, 3. Owner itself
  const bankSource = property?.transferBeneficiary?.bankName
    ? property.transferBeneficiary
    : (owner?.transferBeneficiary?.bankName ? owner.transferBeneficiary : owner);

  if (!bankSource?.bankName) return null;
  return {
    nombre: bankSource.bankName,
    titular: bankSource.bankHolder || '',
    cuit: bankSource.bankCuit || '',
    tipoCuenta: bankSource.bankAccountType || '',
    numeroCuenta: bankSource.bankAccountNumber || '',
    cbu: bankSource.bankCbu || '',
    alias: bankSource.bankAlias || '',
  };
};

// ============================================
// LIQUIDACION — por fecha de pago (ver services/liquidacionPorFecha.js)
// ============================================
//
// Desde 2026-12-04 la Liquidación del mes M se arma con los recibos con fecha en M
// (los adelantos, en el mes que pagan; diseño confirmado por el usuario). Estas funciones conservan las firmas que usan los
// controladores, el mail a propietarios y los templates; el armado vive en un solo lugar.

/** Liquidación de UN contrato en el mes (fila del reporte general) o null. */
const getLiquidacionData = async (groupId, contractId, month, year, options = {}) => {
  const { getLiquidacionPorFecha } = require('./liquidacionPorFecha');
  const rows = await getLiquidacionPorFecha(groupId, month, year, { ...options, contractIds: [contractId] });
  return rows[0] || null;
};

/** Liquidación general del mes. */
const getLiquidacionesAllContracts = async (groupId, month, year, propertyIds = null, options = {}, ownerId = null, contractIds = null) => {
  const { getLiquidacionPorFecha } = require('./liquidacionPorFecha');
  return getLiquidacionPorFecha(groupId, month, year, { ...options, propertyIds, ownerId, contractIds });
};

/** Totales generales (misma función que frontend/src/utils/reportTotals.js). */
const computeGrandTotals = (rows) => require('./liquidacionPorFecha').computeGrandTotalsPorFecha(rows);

// ============================================
// ESTADO DE CUENTAS
// ============================================

const getEstadoCuentasData = async (groupId, contractId) => {
  const contract = await prisma.contract.findFirst({
    where: { id: contractId, groupId },
    include: {
      tenant: true,
      contractTenants: { include: { tenant: true }, orderBy: { isPrimary: 'desc' } },
      property: { include: { owner: true } },
    },
  });

  if (!contract) return null;

  const monthlyRecords = await prisma.monthlyRecord.findMany({
    where: { contractId, groupId },
    orderBy: [{ periodYear: 'asc' }, { periodMonth: 'asc' }],
    include: {
      services: { include: { conceptType: true } },
    },
  });

  const debts = await prisma.debt.findMany({
    where: { contractId, groupId },
    orderBy: { createdAt: 'asc' },
    include: { payments: true },
  });

  const empresa = await getEmpresaData(groupId);

  // Build historial
  const historial = monthlyRecords.map((r) => ({
    periodo: `${MONTH_NAMES[r.periodMonth]} ${r.periodYear}`,
    periodMonth: r.periodMonth,
    periodYear: r.periodYear,
    mesContrato: contractMonthOfRecord({ ...r, contract }),
    alquiler: r.rentAmount,
    servicios: r.servicesTotal,
    punitorios: r.punitoryAmount,
    totalDue: r.totalDue,
    amountPaid: r.amountPaid,
    balance: r.balance,
    status: r.status,
    isPaid: r.isPaid,
  }));

  // Punitorios/pendiente EN VIVO (a hoy, compuesto) por deuda — no el valor congelado.
  const { preloadDebtDependencies } = require('./debtService');
  const debtPreloaded = debts.length > 0 ? await preloadDebtDependencies(debts) : null;
  const debtFigures = new Map();
  for (const d of debts) debtFigures.set(d.id, await liveDebtFigures(d, debtPreloaded));

  const totalPagado = monthlyRecords.reduce((sum, r) => sum + r.amountPaid, 0);
  const totalAdeudado = debts
    .filter((d) => d.status !== 'PAID')
    .reduce((sum, d) => sum + (debtFigures.get(d.id)?.pendiente || 0), 0);

  return {
    empresa,
    inquilino: {
      nombre: getTenantsName(contract),
      dni: (getPrimaryTenant(contract))?.dni || '',
    },
    propiedad: {
      direccion: contract.property.address,
    },
    propietario: {
      nombre: contract.property.owner?.name || 'Sin propietario',
    },
    contrato: {
      inicio: contract.startDate,
      duracion: contract.durationMonths,
      mesActual: contract.currentMonth,
      alquilerBase: contract.baseRent,
    },
    historial,
    resumen: {
      totalPagado,
      totalAdeudado,
      balance: totalPagado - monthlyRecords.reduce((sum, r) => sum + r.totalDue, 0),
    },
    deudas: debts.map((d) => ({
      periodo: d.periodLabel,
      original: d.originalAmount,
      pagado: d.amountPaid,
      punitorios: debtFigures.get(d.id)?.punitorios ?? d.accumulatedPunitory,
      pendiente: debtFigures.get(d.id)?.pendiente ?? d.currentTotal,
      status: d.status,
    })),
    currency: empresa.currency,
  };
};

// ============================================
// RESUMEN EJECUTIVO
// ============================================

const getResumenEjecutivoData = async (groupId, month, year) => {
  const empresa = await getEmpresaData(groupId);

  // Current month data
  const [
    activeContracts,
    totalProperties,
    occupiedProperties,
    monthlyRecordsAgg,
    statusGroups,
    debtsAgg,
  ] = await Promise.all([
    // renewedAt: null => en una renovación anticipada el viejo y el nuevo están
    // activos a la vez; solo cuenta el vigente sin sucesor.
    prisma.contract.count({ where: { groupId, active: true, renewedAt: null } }),
    prisma.property.count({ where: { groupId, isActive: true } }),
    prisma.contract.findMany({
      where: { groupId, active: true },
      distinct: ['propertyId'],
      select: { propertyId: true }
    }),
    prisma.monthlyRecord.aggregate({
      where: { groupId, periodMonth: month, periodYear: year },
      _sum: { amountPaid: true, totalDue: true, punitoryAmount: true },
      _count: { id: true }
    }),
    prisma.monthlyRecord.groupBy({
      by: ['status'],
      where: { groupId, periodMonth: month, periodYear: year },
      _count: { id: true }
    }),
    prisma.debt.findMany({
      where: { groupId, status: { not: 'PAID' } },
      include: { payments: true },
    }),
  ]);

  // Previous month for comparison
  const prevMonth = month === 1 ? 12 : month - 1;
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonthlyRecordsAgg = await prisma.monthlyRecord.aggregate({
    where: { groupId, periodMonth: prevMonth, periodYear: prevYear },
    _sum: { amountPaid: true }
  });

  const ingresosMes = monthlyRecordsAgg._sum.amountPaid || 0;
  const ingresosMesAnterior = prevMonthlyRecordsAgg._sum.amountPaid || 0;
  const totalDueMes = monthlyRecordsAgg._sum.totalDue || 0;
  const punitoryMes = monthlyRecordsAgg._sum.punitoryAmount || 0;
  const totalRecordsCount = monthlyRecordsAgg._count.id || 0;

  // Total de deuda EN VIVO (a hoy, compuesto), no el currentTotal congelado.
  const { preloadDebtDependencies } = require('./debtService');
  const debtPreloaded = debtsAgg.length > 0 ? await preloadDebtDependencies(debtsAgg) : null;
  let totalDeuda = 0;
  for (const d of debtsAgg) totalDeuda += (await liveDebtFigures(d, debtPreloaded)).pendiente;
  totalDeuda = round2(totalDeuda);
  const deudasAbiertas = debtsAgg.length;

  let pagados = 0, parciales = 0, pendientes = 0;
  for (const group of statusGroups) {
    if (group.status === 'COMPLETE') pagados = group._count.id;
    if (group.status === 'PARTIAL') parciales = group._count.id;
    if (group.status === 'PENDING') pendientes = group._count.id;
  }

  return {
    empresa,
    periodo: {
      mes: month,
      anio: year,
      label: `${MONTH_NAMES[month]} ${year}`,
    },
    kpis: {
      ingresosMes,
      ingresosMesAnterior,
      variacionIngresos: ingresosMesAnterior > 0
        ? ((ingresosMes - ingresosMesAnterior) / ingresosMesAnterior * 100).toFixed(1)
        : null,
      totalDueMes,
      cobranza: totalDueMes > 0 ? ((ingresosMes / totalDueMes) * 100).toFixed(1) : 0,
      punitoryMes,
      totalDeuda,
      deudasAbiertas,
      contratosActivos: activeContracts,
      totalPropiedades: totalProperties,
      ocupacion: totalProperties > 0
        ? ((occupiedProperties.length / totalProperties) * 100).toFixed(1)
        : 0,
    },
    estadoPagos: {
      pagados,
      parciales,
      pendientes,
      total: totalRecordsCount,
    },
    currency: empresa.currency,
  };
};

// ============================================
// CARTA DOCUMENTO
// ============================================

const getCartaDocumentoData = async (groupId, contractId) => {
  const contract = await prisma.contract.findFirst({
    where: { id: contractId, groupId },
    include: {
      tenant: true,
      contractTenants: { include: { tenant: true }, orderBy: { isPrimary: 'desc' } },
      property: { include: { owner: true } },
    },
  });

  if (!contract) return null;

  const debts = await prisma.debt.findMany({
    where: { contractId, groupId, status: { not: 'PAID' } },
    orderBy: { createdAt: 'asc' },
  });

  const empresa = await getEmpresaData(groupId);
  const primaryTenant = getPrimaryTenant(contract);

  // Montos EN VIVO (a hoy, compuesto) — la carta documento debe reflejar la deuda al día.
  const { preloadDebtDependencies } = require('./debtService');
  const debtPreloaded = debts.length > 0 ? await preloadDebtDependencies(debts) : null;
  const deudas = [];
  let totalDeuda = 0;
  for (const d of debts) {
    const f = await liveDebtFigures(d, debtPreloaded);
    deudas.push({ periodo: d.periodLabel, monto: f.pendiente, punitorios: f.punitorios });
    totalDeuda += f.pendiente;
  }
  totalDeuda = round2(totalDeuda);

  return {
    empresa,
    deudor: {
      nombre: getTenantsName(contract),
      dni: primaryTenant?.dni || '',
      email: primaryTenant?.email || '',
    },
    propiedad: {
      direccion: contract.property.address,
    },
    deudas,
    totalDeuda,
    fecha: new Date(),
    currency: empresa.currency,
  };
};

// ============================================
// EVOLUCION DE INGRESOS
// ============================================

const getEvolucionIngresosData = async (groupId, year) => {
  const empresa = await getEmpresaData(groupId);

  const [aggData, statusData] = await Promise.all([
    prisma.monthlyRecord.groupBy({
      by: ['periodMonth'],
      where: { groupId, periodYear: year },
      _sum: { totalDue: true, amountPaid: true },
      _count: { id: true },
    }),
    prisma.monthlyRecord.groupBy({
      by: ['periodMonth'],
      where: { groupId, periodYear: year, status: 'COMPLETE' },
      _count: { id: true },
    })
  ]);

  const aggMap = new Map();
  for (const row of aggData) {
    aggMap.set(row.periodMonth, row);
  }

  const statusMap = new Map();
  for (const row of statusData) {
    statusMap.set(row.periodMonth, row._count.id);
  }

  // Group by month
  const meses = [];
  for (let m = 1; m <= 12; m++) {
    const agg = aggMap.get(m) || { _sum: { totalDue: 0, amountPaid: 0 }, _count: { id: 0 } };
    const pagados = statusMap.get(m) || 0;

    meses.push({
      mes: m,
      label: MONTH_NAMES[m],
      totalDue: agg._sum.totalDue || 0,
      amountPaid: agg._sum.amountPaid || 0,
      contratos: agg._count.id || 0,
      pagados,
    });
  }

  const totalAnual = meses.reduce((sum, m) => sum + m.amountPaid, 0);

  return {
    empresa,
    anio: year,
    meses,
    totalAnual,
    currency: empresa.currency,
  };
};

// ============================================
// PAGO EFECTIVO (from MonthlyRecord)
// ============================================

const getPagoEfectivoFromRecord = async (groupId, monthlyRecordId, transactionId = null) => {
  const record = await prisma.monthlyRecord.findFirst({
    where: { id: monthlyRecordId, groupId },
    include: {
      contract: {
        include: {
          tenant: true,
          contractTenants: { include: { tenant: true }, orderBy: { isPrimary: 'desc' } },
          property: {
            include: {
              owner: {
                select: { id: true, name: true, dni: true, phone: true },
              },
              transferBeneficiary: {
                select: { id: true, name: true, dni: true },
              },
            },
          },
        },
      },
      services: {
        include: { conceptType: true },
      },
      transactions: {
        include: { concepts: true },
        orderBy: { paymentDate: 'asc' },
      },
      debt: {
        include: { payments: { orderBy: { createdAt: 'asc' } } },
      },
    },
  });

  if (!record) return null;

  const empresa = await getEmpresaData(groupId);
  const { contract } = record;
  const txs = record.transactions || [];

  // ── Si se pide un recibo de una transacción específica (2°, 3° pago parcial), ──
  // usar los concepts de esa transacción y su monto, NO los del record completo
  const targetTx = transactionId ? txs.find(t => t.id === transactionId) : null;

  let conceptos, total, fecha, paymentMethod, receiptNumber;

  if (targetTx) {
    // Recibo de UN pago específico
    fecha = targetTx.paymentDate;
    paymentMethod = targetTx.paymentMethod;
    total = targetTx.amount;

    // Usar concepto a los concepts guardados en esa transacción
    const CONCEPT_LABELS = {
      ALQUILER: 'Alquiler',
      MULTA_RESCISION: 'Multa Rescisión',
      PUNITORIOS: 'Punitorios',
      IVA: 'IVA 21%',
      A_FAVOR: 'Saldo a favor',
      SOBREPAGO: 'Pago en exceso',
    };
    const mesVencidoTx = record.periodMonth === 1 ? 12 : record.periodMonth - 1;
    const anioVencidoTx = record.periodMonth === 1 ? record.periodYear - 1 : record.periodYear;
    const serviceByName = Object.fromEntries(
      (record.services || []).map(s => [s.conceptType?.name, s.conceptType?.category])
    );
    conceptos = targetTx.concepts
      // Excluye créditos negativos del total visible (comportamiento pre-existente, sin
      // tocar). Excepción puntual: el A_FAVOR informativo que arma payDebt (amount:0,
      // "ya descontado del total a pagar") SÍ debe pasar — antes ni siquiera se creaba
      // ese concepto (síntoma: el recibo de pago de una deuda no mostraba el saldo a
      // favor aplicado). No se toca el resto de A_FAVOR (p.ej. el -previousBalance del
      // pago normal de mes, paymentTransactionService.js): ese es un problema latente
      // aparte, fuera del alcance de este fix.
      .filter(c => c.amount > 0 || (c.type === 'A_FAVOR' && c.amount === 0))
      .map(c => {
        const baseLabel = c.description || CONCEPT_LABELS[c.type] || c.type;
        const cat = serviceByName[c.type];
        const showPeriodo = cat === 'IMPUESTO' || cat === 'SERVICIO';
        return {
          concepto: showPeriodo ? `${baseLabel} | Período: ${MONTH_NAMES[mesVencidoTx]} ${anioVencidoTx}` : baseLabel,
          importe: c.amount,
        };
      });

    // Usar número de recibo de la transacción si lo tiene, sino generar uno
    receiptNumber = targetTx.receiptNumber ||
      `REC-${record.periodYear}${String(record.periodMonth).padStart(2, '0')}-${contractMonthOfRecord(record)}-P${txs.indexOf(targetTx) + 1}`;
  } else {
    // Recibo global del registro (comportamiento original)
    fecha = txs[txs.length - 1]?.paymentDate || new Date();
    paymentMethod = txs[txs.length - 1]?.paymentMethod || 'EFECTIVO';
    receiptNumber = `REC-${record.periodYear}${String(record.periodMonth).padStart(2, '0')}-${contractMonthOfRecord(record)}`;

    // Punitorio REAL del período a mostrar (no el congelado `record.punitoryAmount`):
    //  - Sin deuda: suma de los conceptos PUNITORIOS de todas las transacciones.
    //  - Con deuda: el punitorio de la deuda (fuente de verdad), igual que el enrichment
    //    de Control Mensual (monthlyRecordService): si PAID → accumulatedPunitory; si viva
    //    → unpaidAccumulatedPunitory + newPunitoryAmount (NO accumulated+new, que duplicaría).
    // `punitoryDaysLabel`: días de mora a mostrar. `record.punitoryDays` es el congelado
    // del último pago (suele quedar 0 en pagos en tandas / deuda) → mostraba "0 días" con
    // un monto grande. Usamos los días TOTALES de mora del período (desde el inicio del
    // punitorio hasta la fecha de corte). OJO: con pagos parciales el monto NO es
    // días×tasa×base (cada pago baja la base sobre la que siguen corriendo), por eso los
    // días son el tiempo transcurrido, no una reconstrucción lineal del monto.
    // Más la mora que pagó el saldo a favor (sin concepto propio): si no, el total sale en $0.
    let truePunitory = round2(sumPunitoryConcepts(txs) + (storedCreditPaidPunitory(txs) || 0));
    let punitoryDaysLabel = record.punitoryDays || 0;
    if (record.debt) {
      const debtStart = record.debt.punitoryStartDate ? new Date(record.debt.punitoryStartDate) : null;
      if (record.debt.status === 'PAID') {
        truePunitory = round2(record.debt.accumulatedPunitory || 0);
        const end = record.debt.lastPaymentDate || record.debt.closedAt;
        if (debtStart && end) punitoryDaysLabel = Math.max(diffCalendarDays(new Date(end), debtStart) + 1, 0);
      } else {
        const debtService = require('./debtService');
        // A-25: día ART correcto (string, TZ-inmune), no `new Date()` crudo del proceso.
        const live = await debtService.calculateDebtPunitory(record.debt, getTodayLocalString(), null, true);
        truePunitory = round2((live.unpaidAccumulatedPunitory || 0) + (live.newPunitoryAmount || 0));
        const end = live.endDate || getTodayLocalDate();
        if (debtStart) punitoryDaysLabel = Math.max(diffCalendarDays(new Date(end), debtStart) + 1, 0);
      }
    } else if (truePunitory > 0 && !record.punitoryDays && contract?.punitoryStartDay) {
      // Mes SIN deuda donde `record.punitoryDays` quedó en 0 (el último pago no sumó días
      // nuevos) pero SÍ se pagaron punitorios en tandas anteriores → mostraría "0 días".
      // Mostramos los días de mora transcurridos: desde el día de inicio de punitorios del
      // período hasta el último pago que imputó punitorios. (Cuando `record.punitoryDays`
      // ya es > 0 —el caso normal de un solo pago— se respeta ese valor congelado.)
      const start = new Date(record.periodYear, record.periodMonth - 1, contract.punitoryStartDay);
      const lastPunTx = [...txs].reverse().find((t) => (t.concepts || []).some((cc) => cc.type === 'PUNITORIOS'));
      // A-25: fallback al día ART correcto, no `new Date()` crudo del proceso.
      const end = lastPunTx?.paymentDate || txs[txs.length - 1]?.paymentDate || getTodayLocalDate();
      punitoryDaysLabel = Math.max(diffCalendarDays(new Date(end), start) + 1, 0);
    }

    // Total canónico = misma fórmula que liveTotalDue/totalHistorico del enrichment,
    // así el recibo y el modal (Historial / Control Mensual) muestran el MISMO número.
    const ivaAmount = record.includeIva ? record.rentAmount * 0.21 : 0;
    const truePunitoryForTotal = record.punitoryForgiven ? 0 : truePunitory;
    total = Math.max(
      round2(record.rentAmount + record.servicesTotal + ivaAmount + truePunitoryForTotal - record.previousBalance),
      0
    );

    conceptos = [];
    const mesLabel = MONTH_NAMES[record.periodMonth];
    if (record.rentAmount > 0) {
      const isMultaRescision = (() => {
        if (record.services?.some(s => s.conceptType?.name === 'MULTA_RESCISION')) return true;
        const rescindedAt = record.contract?.rescindedAt;
        if (!rescindedAt) return false;
        const rescDate = new Date(rescindedAt);
        let pm = rescDate.getMonth() + 2;
        let py = rescDate.getFullYear();
        if (pm > 12) { pm = 1; py++; }
        return record.periodMonth === pm && record.periodYear === py;
      })();
      conceptos.push({
        concepto: isMultaRescision
          ? `Multa Rescisión ${mesLabel} (Mes ${contractMonthOfRecord(record)})`
          : `Alquiler ${mesLabel} (Mes ${contractMonthOfRecord(record)})`,
        importe: record.rentAmount,
      });
    }

    const mesVencido = record.periodMonth === 1 ? 12 : record.periodMonth - 1;
    const anioVencido = record.periodMonth === 1 ? record.periodYear - 1 : record.periodYear;
    for (const svc of record.services) {
      const isDiscount = svc.conceptType?.category === 'DESCUENTO' || svc.conceptType?.category === 'BONIFICACION';
      const cat = svc.conceptType?.category;
      const label = formatServiceLabel(svc);
      const showPeriodo = cat === 'IMPUESTO' || cat === 'SERVICIO';
      conceptos.push({
        concepto: showPeriodo ? `${label} | Período: ${MONTH_NAMES[mesVencido]} ${anioVencido}` : label,
        importe: isDiscount ? -Math.abs(svc.amount) : svc.amount,
      });
    }

    // A-19: el TOTAL de este recibo (arriba) incluye IVA y resta el saldo a favor, pero
    // esos renglones no estaban en el detalle → la suma visible no cuadraba con el TOTAL
    // impreso. Se agregan acá con los mismos valores ya usados para calcular `total`
    // (no se recalcula nada nuevo), para que Σ renglones === TOTAL.
    if (ivaAmount > 0) {
      conceptos.push({
        concepto: 'IVA 21%',
        importe: round2(ivaAmount),
      });
    }

    if (truePunitory > 0 && !record.punitoryForgiven) {
      conceptos.push({
        concepto: `Punitorios (${punitoryDaysLabel} días)`,
        importe: truePunitory,
      });
    }

    if (record.previousBalance > 0) {
      conceptos.push({
        concepto: 'Saldo a favor',
        importe: -round2(record.previousBalance),
      });
    }
  }

  return {
    empresa,
    receiptNumber,
    fecha,
    inquilino: {
      nombre: getTenantsName(contract),
      dni: (getPrimaryTenant(contract))?.dni || '',
    },
    propiedad: {
      direccion: contract.property.address,
    },
    propietario: {
      nombre: contract.property.owner?.name || '',
      dni: contract.property.owner?.dni || '',
    },
    periodo: {
      mes: record.periodMonth,
      anio: record.periodYear,
      label: `${MONTH_NAMES[record.periodMonth]} ${record.periodYear}`,
    },
    conceptos,
    total,
    totalEnLetras: numeroATexto(total),
    paymentMethod,
    pagos: txs.map(t => ({
      fecha: t.paymentDate,
      monto: t.amount,
      metodo: t.paymentMethod === 'TRANSFERENCIA' ? 'Transferencia' : t.paymentMethod === 'EFECTIVO' ? 'Efectivo' : t.paymentMethod,
    })),
    currency: empresa.currency,
    monthlyRecordId: record.id,
  };
};

// ============================================
// AJUSTES MES
// ============================================

const getAjustesMesData = async (groupId, month, year) => {
  const empresa = await getEmpresaData(groupId);

  // Import the service function that gets contracts with adjustments
  const { getContractsWithAdjustmentInCalendar } = require('./adjustmentService');

  // Get contracts that should adjust in this calendar month
  const contractsWithAdjustments = await getContractsWithAdjustmentInCalendar(groupId, month, year);

  const ajustes = [];

  for (const contract of contractsWithAdjustments) {
    // Si tiene historial aplicado, mostrar el último ajuste aplicado para este mes
    if (contract.applied && contract.rentHistory.length > 0) {
      const lastHistory = contract.rentHistory[0]; // ya viene ordenado desc
      ajustes.push({
        contractId: contract.id,
        inquilino: getTenantsName(contract),
        propiedad: contract.property.address,
        alquilerAnterior: contract.rentBeforeAdjustment,
        indice: contract.adjustmentIndex.name,
        porcentajeAjuste: lastHistory.adjustmentPercent,
        alquilerNuevo: lastHistory.rentAmount,
        aplicado: true,
        fechaAplicacion: lastHistory.createdAt,
      });
    } else {
      // Si no tiene historial, mostrar el ajuste pendiente
      const porcentajeAjuste = contract.adjustmentIndex.currentValue;
      const alquilerNuevo = Math.round(contract.rentBeforeAdjustment * (1 + porcentajeAjuste / 100));

      ajustes.push({
        contractId: contract.id,
        inquilino: getTenantsName(contract),
        propiedad: contract.property.address,
        alquilerAnterior: contract.rentBeforeAdjustment,
        indice: contract.adjustmentIndex.name,
        porcentajeAjuste,
        alquilerNuevo,
        aplicado: false,
        fechaAplicacion: null,
      });
    }
  }

  return {
    empresa,
    periodo: {
      mes: month,
      anio: year,
      label: `${MONTH_NAMES[month]} ${year}`,
    },
    ajustes,
    currency: empresa.currency,
  };
};

// ============================================
// CONTROL MENSUAL
// ============================================

const getControlMensualData = async (groupId, month, year) => {
  const empresa = await getEmpresaData(groupId);

  const records = await prisma.monthlyRecord.findMany({
    where: { groupId, periodMonth: month, periodYear: year },
    include: {
      contract: {
        include: {
          tenant: true,
          contractTenants: { include: { tenant: true }, orderBy: { isPrimary: 'desc' } },
          property: { include: { owner: true } },
        },
      },
      services: {
        include: { conceptType: true },
      },
      transactions: {
        include: { concepts: { select: { type: true, amount: true } } },
        orderBy: { paymentDate: 'asc' },
      },
      debt: { include: { payments: true } },
    },
    orderBy: [
      { contract: { property: { address: 'asc' } } },
    ],
  });

  // Round currency to 2 decimals; zero out floating-point noise below half a cent
  const r2 = (v) => {
    const rounded = Math.round((v || 0) * 100) / 100;
    return Math.abs(rounded) < 0.005 ? 0 : rounded;
  };

  // Preload para punitorios EN VIVO de las deudas (evita N+1).
  const debtsForPreload = records.map((r) => r.debt).filter(Boolean);
  const { preloadDebtDependencies } = require('./debtService');
  const debtPreloaded = debtsForPreload.length > 0 ? await preloadDebtDependencies(debtsForPreload) : null;

  const registros = await Promise.all(records.map(async (r) => {
    const txs = r.transactions || [];

    // Punitorios y total a mostrar (consistente con el Control Mensual web):
    //  - Con deuda viva: punitorio EN VIVO (compuesto) + total = alquiler+servicios+IVA+punit−aFavor.
    //  - Con deuda PAID: el acumulado de la deuda.
    //  - Sin deuda: suma real de conceptos PUNITORIOS (no el congelado del último pago).
    let punitoriosOut, totalOut, punitoryDaysOut = r.punitoryDays || 0;
    if (r.debt && r.debt.status !== 'PAID') {
      const f = await liveDebtFigures(r.debt, debtPreloaded);
      punitoriosOut = r2(f.punitorios);
      const iva = r.includeIva ? r.ivaAmount : 0;
      totalOut = r2(r.rentAmount + r.servicesTotal + iva + f.punitorios - r.previousBalance);
      // A-25: día ART correcto (string, TZ-inmune), no `new Date()` crudo del proceso.
      if (r.debt.punitoryStartDate) punitoryDaysOut = Math.max(diffCalendarDays(getTodayLocalString(), new Date(r.debt.punitoryStartDate)) + 1, 0);
    } else if (r.debt) {
      punitoriosOut = r2(r.debt.accumulatedPunitory || 0);
      totalOut = r2(r.totalDue);
    } else {
      punitoriosOut = r2((r.punitoryForgiven ? 0 : sumPunitoryConcepts(txs)) + (storedCreditPaidPunitory(txs) || 0));
      totalOut = r2(r.totalDue);
    }

    const fechasPago = txs.length > 0
      ? txs.map((t) => new Date(t.paymentDate).toLocaleDateString('es-AR')).join(', ')
      : r.fullPaymentDate
        ? new Date(r.fullPaymentDate).toLocaleDateString('es-AR')
        : null;

    const obsPartes = [
      r.observations,
      ...txs.filter((t) => t.observations).map((t, i) => `Pago ${i + 1}: ${t.observations}`),
    ].filter(Boolean);
    const observaciones = obsPartes.join(' | ') || null;

    // For balance-related fields: anything within $0.50 is noise → treat as 0
    const cleanBal = (v) => {
      const rounded = Math.round((v || 0) * 100) / 100;
      return Math.abs(rounded) < 0.5 ? 0 : rounded;
    };

    const balance = cleanBal(r.balance);
    const aFavorSig = balance > 0 ? balance : 0;
    const debeSig = balance < 0 ? -balance : 0;

    const serviciosDetalle = r.services.length > 0
      ? r.services.map((s) => {
        const nombre = s.conceptType?.label || s.conceptType?.name || 'Servicio';
        return `${nombre}: $${r2(s.amount).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      }).join('\n')
      : null;

    return {
      monthlyRecordId: r.id,
      contractType: r.contract.contractType || 'INQUILINO',
      dueno: r.contract.property.owner?.name || '',
      inquilino: getTenantsName(r.contract),
      propiedad: r.contract.property.address,
      mesContrato: contractMonthOfRecord({ ...r, contract: r.contract }),
      alquiler: r2(r.rentAmount),
      servicios: r2(r.servicesTotal),
      serviciosDetalle,
      iva: r2(r.includeIva ? r.ivaAmount : 0),
      aFavorAnt: r2(r.previousBalance > 0 ? r.previousBalance : 0),
      punitorios: punitoriosOut,
      punitoryDays: punitoryDaysOut,
      punitoryForgiven: r.punitoryForgiven || false,
      total: totalOut,
      fechasPago,
      pagado: r2(r.amountPaid),
      aFavorSig,
      debeSig,
      saldo: balance,
      estado: r.status,
      isPaid: r.isPaid,
      fechaPago: r.fullPaymentDate,
      cancelo: r.isCancelled,
      observaciones,
    };
  }));

  const totales = {
    alquiler: registros.reduce((s, r) => s + r.alquiler, 0),
    servicios: registros.reduce((s, r) => s + r.servicios, 0),
    iva: registros.reduce((s, r) => s + r.iva, 0),
    aFavorAnt: registros.reduce((s, r) => s + r.aFavorAnt, 0),
    punitorios: registros.reduce((s, r) => s + r.punitorios, 0),
    total: registros.reduce((s, r) => s + r.total, 0),
    pagado: registros.reduce((s, r) => s + r.pagado, 0),
    aFavorSig: registros.reduce((s, r) => s + r.aFavorSig, 0),
    debeSig: registros.reduce((s, r) => s + r.debeSig, 0),
    saldo: registros.reduce((s, r) => s + r.saldo, 0),
  };

  return {
    empresa,
    periodo: {
      mes: month,
      anio: year,
      label: `${MONTH_NAMES[month]} ${year}`,
    },
    registros,
    totales,
    currency: empresa.currency,
  };
};

// ============================================
// IMPUESTOS
// ============================================

const getImpuestosData = async (groupId, month, year, propertyIds = null, ownerId = null, contractIds = null) => {
  const empresa = await getEmpresaData(groupId);

  // Build where clause with all filters applied at DB level (avoids post-fetch in-memory filtering)
  const where = { groupId, periodMonth: month, periodYear: year };

  if (contractIds && contractIds.length > 0) {
    where.contractId = { in: contractIds };
  } else if (propertyIds && propertyIds.length > 0) {
    where.contract = { propertyId: { in: propertyIds } };
  }

  if (ownerId) {
    where.contract = { ...where.contract, property: { ownerId } };
  }

  const contractBaseInclude = {
    tenant: true,
    contractTenants: { include: { tenant: true }, orderBy: { isPrimary: 'desc' } },
    property: {
      include: { owner: { include: { transferBeneficiary: true } } },
    },
  };

  const records = await prisma.monthlyRecord.findMany({
    where,
    include: {
      contract: {
        include: {
          ...contractBaseInclude,
          debts: { where: { status: { not: 'PAID' } }, orderBy: { createdAt: 'asc' } },
        },
      },
      services: {
        include: {
          conceptType: true,
        },
      },
    },
  });

  // "Mes vencido" logic: the period displayed is the previous month
  const mesVencido = month === 1 ? 12 : month - 1;
  const anioVencido = month === 1 ? year - 1 : year;

  const coveredContractIds = new Set();
  const impuestos = [];

  for (const record of records) {
    const taxServices = record.services.filter(
      (s) => s.conceptType?.category === 'IMPUESTO' || s.conceptType?.category === 'SERVICIO'
    );
    const isPropietario = record.contract.contractType === 'PROPIETARIO';
    const debts = isPropietario ? (record.contract.debts || []) : [];
    if (taxServices.length === 0 && debts.length === 0) continue;

    coveredContractIds.add(record.contractId);
    const owner = record.contract.property.owner;
    const deudasVivas = await Promise.all(debts.map(async (d) => {
      const live = await liveDebtFigures(d);
      return {
        periodo: d.periodLabel,
        original: d.originalAmount,
        pagado: d.amountPaid,
        punitorios: live.punitorios,
        pendiente: live.pendiente,
        status: d.status,
      };
    }));

    impuestos.push({
      inquilino: getTenantsName(record.contract),
      propiedad: record.contract.property.address,
      propietario: owner?.name || 'Sin propietario',
      impuestos: taxServices.map((s) => ({
        concepto: `${s.conceptType?.label || s.description || 'Impuesto/Servicio'} (período ${MONTH_NAMES[mesVencido]})`,
        monto: s.amount,
      })),
      totalImpuestos: taxServices.reduce((sum, s) => sum + s.amount, 0),
      banco: resolveOwnerBank(owner) || empresa.banco,
      beneficiario: owner?.transferBeneficiary?.name || null,
      deudas: deudasVivas,
      totalDeuda: deudasVivas.reduce((sum, d) => sum + d.pendiente, 0),
    });
  }

  // Contracts with open debts but no MonthlyRecord in the current period
  const debtWhere = { groupId, status: { not: 'PAID' } };
  if (contractIds && contractIds.length > 0) {
    debtWhere.contractId = { in: contractIds };
  } else if (propertyIds && propertyIds.length > 0) {
    debtWhere.contract = { propertyId: { in: propertyIds } };
  }
  if (ownerId) {
    debtWhere.contract = { ...debtWhere.contract, property: { ownerId } };
  }
  debtWhere.contract = { ...debtWhere.contract, contractType: 'PROPIETARIO' };

  const openDebts = await prisma.debt.findMany({
    where: debtWhere,
    include: { contract: { include: contractBaseInclude } },
    orderBy: { createdAt: 'asc' },
  });

  const debtsByContract = new Map();
  for (const debt of openDebts) {
    if (coveredContractIds.has(debt.contractId)) continue;
    if (!debtsByContract.has(debt.contractId)) {
      debtsByContract.set(debt.contractId, { contract: debt.contract, debts: [] });
    }
    debtsByContract.get(debt.contractId).debts.push(debt);
  }

  for (const { contract, debts } of debtsByContract.values()) {
    const owner = contract.property.owner;
    const deudasVivas = await Promise.all(debts.map(async (d) => {
      const live = await liveDebtFigures(d);
      return {
        periodo: d.periodLabel,
        original: d.originalAmount,
        pagado: d.amountPaid,
        punitorios: live.punitorios,
        pendiente: live.pendiente,
        status: d.status,
      };
    }));

    impuestos.push({
      inquilino: getTenantsName(contract),
      propiedad: contract.property.address,
      propietario: owner?.name || 'Sin propietario',
      impuestos: [],
      totalImpuestos: 0,
      banco: resolveOwnerBank(owner) || empresa.banco,
      beneficiario: owner?.transferBeneficiary?.name || null,
      deudas: deudasVivas,
      totalDeuda: deudasVivas.reduce((sum, d) => sum + d.pendiente, 0),
    });
  }

  const grandTotal = impuestos.reduce((sum, i) => sum + i.totalImpuestos, 0);
  const grandTotalDeuda = impuestos.reduce((sum, i) => sum + i.totalDeuda, 0);
  const grandTotalAbonar = grandTotal + grandTotalDeuda;

  return {
    empresa,
    periodo: {
      mes: month,
      anio: year,
      label: `${MONTH_NAMES[month]} ${year}`,
      mesVencido,
      anioVencido,
      labelVencido: `${MONTH_NAMES[mesVencido]} ${anioVencido}`,
    },
    impuestos,
    grandTotal,
    grandTotalDeuda,
    grandTotalAbonar,
    grandTotalAbonarEnLetras: numeroATexto(grandTotalAbonar),
    grandTotalEnLetras: numeroATexto(grandTotal),
    currency: empresa.currency,
  };
};

// ============================================
// VENCIMIENTOS
// ============================================

const getVencimientosData = async (groupId) => {
  const empresa = await getEmpresaData(groupId);

  const contracts = await prisma.contract.findMany({
    // Un contrato ya renovado no es un vencimiento a atender: su sucesión está resuelta.
    where: { groupId, active: true, renewedAt: null },
    include: {
      tenant: true,
      contractTenants: { include: { tenant: true }, orderBy: { isPrimary: 'desc' } },
      property: true,
    },
  });

  const now = new Date();

  const vencimientos = [];
  for (const contract of contracts) {
    const startDate = new Date(contract.startDate);
    const endDate = new Date(startDate);
    endDate.setMonth(endDate.getMonth() + contract.durationMonths);
    endDate.setDate(endDate.getDate() - 1);

    // Compare by month only (ignore day/time/timezone issues)
    const monthsDiff = (endDate.getFullYear() - now.getFullYear()) * 12 + (endDate.getMonth() - now.getMonth());
    if (monthsDiff <= 3) {
      vencimientos.push({
        contractId: contract.id,
        inquilino: getTenantsName(contract),
        propiedad: contract.property.address,
        inicio: contract.startDate,
        vencimiento: endDate,
        alquiler: contract.baseRent,
        diasRestantes: Math.ceil((endDate - now) / (1000 * 60 * 60 * 24)),
      });
    }
  }

  // Sort by days remaining (most urgent first)
  vencimientos.sort((a, b) => a.diasRestantes - b.diasRestantes);

  return {
    empresa,
    fecha: now,
    vencimientos,
    currency: empresa.currency,
  };
};

module.exports = {
  getEmpresaData,
  computeGrandTotals,
  getLiquidacionData,
  getLiquidacionesAllContracts,
  getEstadoCuentasData,
  getResumenEjecutivoData,
  getCartaDocumentoData,
  getEvolucionIngresosData,
  getPagoEfectivoFromRecord,
  getAjustesMesData,
  getControlMensualData,
  getImpuestosData,
  getVencimientosData,
  resolveOwnerBank,
  MONTH_NAMES,
  findAjusteForMonth,
  groupTransaccionesByFecha,
};
