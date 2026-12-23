// Fecha en que entró la plata del saldo a favor que un mes recibe del anterior.
//
// FUENTE ÚNICA: Control Mensual, el recálculo, el modal de pago, el cobro y el cierre la necesitan
// para `moraPorCreditoTardio` (el saldo a favor frena la mora recién desde ese día). Caso Airaldi,
// diciembre 2026: el modal y el cobro no la tenían, pedían $0 y guardaban la mora como sobrepago.
const prisma = require('../lib/prisma');

/** Fecha (Date) del último pago de una lista de transacciones, por fecha de pago. */
function lastPaymentDate(transactions) {
  let last = null;
  for (const t of transactions || []) {
    const d = new Date(t.paymentDate);
    if (!last || d > last) last = d;
  }
  return last;
}

/**
 * Fecha en que se generó el saldo a favor que `record` recibe del mes anterior: el último pago
 * de ese mes (o, si no tuvo pagos, la del anterior, y así). `null` si no se puede saber (p. ej.
 * el primer mes de un contrato renovado): ahí se sigue calculando a hoy.
 */
async function previousRecordCreditDate(record, db = prisma) {
  const prevs = await db.monthlyRecord.findMany({
    where: { contractId: record.contractId, monthNumber: { lt: record.monthNumber } },
    orderBy: { monthNumber: 'desc' },
    take: 6,
    select: { transactions: { select: { paymentDate: true } } },
  });
  for (const p of prevs) {
    const d = lastPaymentDate(p.transactions);
    if (d) return d;
  }
  return null;
}

/** Fecha del saldo a favor de cada contrato para (month, year): último pago del mes anterior más cercano con pagos. Sólo lectura. */
const lastPaymentDateBefore = async (contractIds, month, year) => {
  const out = new Map();
  if (!contractIds.length) return out;
  const txs = await prisma.paymentTransaction.findMany({
    where: {
      monthlyRecord: {
        contractId: { in: contractIds },
        OR: [{ periodYear: { lt: year } }, { periodYear: year, periodMonth: { lt: month } }],
      },
      paymentDate: { gte: new Date(year - 1, month - 1, 1) },
    },
    select: { paymentDate: true, monthlyRecord: { select: { contractId: true, periodMonth: true, periodYear: true } } },
  });
  // Igual que `runningCreditDate`: el último pago del mes ANTERIOR más cercano que tuvo pagos.
  const mejor = new Map();
  for (const t of txs) {
    const c = t.monthlyRecord.contractId;
    const k = t.monthlyRecord.periodYear * 12 + t.monthlyRecord.periodMonth;
    const d = new Date(t.paymentDate);
    const x = mejor.get(c);
    if (!x || k > x.k || (k === x.k && d > x.d)) mejor.set(c, { k, d });
  }
  for (const [c, x] of mejor) out.set(c, x.d);
  return out;
};

module.exports = { lastPaymentDate, previousRecordCreditDate, lastPaymentDateBefore };
