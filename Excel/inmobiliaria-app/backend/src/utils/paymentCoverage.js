'use strict';

/**
 * FUENTE ÚNICA de "cuánto falta de cada concepto" de un mes, a partir de los RECIBOS REALES.
 *
 * Antes, el cobro (`registerPaymentCore`) y la Deuda (`calculateImputation`) volvían a
 * repartir el EFECTIVO TOTAL ya cobrado (`record.amountPaid`) en cascada, cada uno en su
 * orden, contra los cargos ACTUALES del mes. Si entre un pago y el siguiente se cargaba,
 * subía, bajaba o borraba un servicio, el reparto supuesto ya no coincidía con lo que
 * dicen los recibos y el siguiente recibo etiquetaba mal (auditoría 2026-12-04, casos reales):
 *   - Tapia mar-2026: Cochera cargada 1 minuto después del primer pago → el segundo pago
 *     de $35.000 se guardó como ALQUILER y la cochera nunca figuró como cobrada.
 *   - Ciuro ago-2026: expensas cargadas después del primer pago → $27.310 de alquiler de más
 *     y $164.070 de expensas de menos.
 *   - Dávila jun-2026: `amountPaid` viejo → un pago que cubría todo quedó como
 *     ALQUILER $23.568 + SOBREPAGO $426.432.
 *
 * Regla: lo ya cubierto de cada concepto = lo que dicen sus conceptos reales. Lo que se pagó
 * de más en algún concepto (servicio que después bajó o se borró, alquiler que bajó) y los
 * SOBREPAGO anteriores son plata ya entregada: cubren lo que falta en el orden del motor de
 * cobro, servicios → alquiler → IVA.
 *
 * Mismas convenciones que el cobro: el DESCUENTO/BONIFICACION se imputa contra el alquiler,
 * después contra el IVA y después contra los servicios. El saldo a favor del mes anterior NO
 * entra acá: cada llamador decide si lo aplica (el cobro sí, la Deuda lo resta al final).
 */

const round2 = (n) => Math.round((n || 0) * 100) / 100;
const RENT_TYPES = new Set(['ALQUILER', 'ALQUILER_DEUDA', 'MULTA_RESCISION']);
const DISCOUNT_CATS = new Set(['DESCUENTO', 'BONIFICACION']);

/**
 * Lo que se debe de cada concepto (sin pagos), con el descuento ya imputado.
 * @param {object} record  rentAmount, services[{amount, conceptType{name,category,label}}]
 * @param {number} iva     IVA del mes (el cobro usa rent*0.21; la Deuda, record.ivaAmount)
 */
const computeOwed = (record, iva) => {
  const services = [];
  let discount = 0;
  for (const s of record.services || []) {
    const cat = s.conceptType?.category;
    if (DISCOUNT_CATS.has(cat)) discount += Math.abs(s.amount || 0);
    else services.push({ name: s.conceptType?.name || 'SERVICIO', service: s, amount: s.amount || 0 });
  }
  let pending = round2(discount);
  const rent = round2(Math.max((record.rentAmount || 0) - pending, 0));
  pending = round2(Math.max(pending - (record.rentAmount || 0), 0));
  const ivaOwed = round2(Math.max((iva || 0) - pending, 0));
  pending = round2(Math.max(pending - (iva || 0), 0));
  // Descuento mayor que alquiler + IVA: lo que sobra baja los servicios, en orden.
  for (const sv of services) {
    if (pending <= 0) break;
    const d = Math.min(pending, sv.amount);
    sv.amount = round2(sv.amount - d);
    pending = round2(pending - d);
  }
  return { services, rent, iva: ivaOwed, discount: round2(discount) };
};

/**
 * Clasifica los conceptos de los recibos (misma lectura que la auditoría).
 * A_FAVOR y las líneas de descuento son informativas: no son plata.
 */
const sumConcepts = (transactions, serviceNames, discountNames) => {
  const paid = { cash: 0, rent: 0, iva: 0, pun: 0, sobre: 0, svcDeuda: 0, services: {}, unknown: {} };
  for (const t of transactions || []) {
    paid.cash += t.amount || 0;
    for (const c of t.concepts || []) {
      const amt = c.amount || 0;
      if (c.type === 'A_FAVOR' || discountNames.has(c.type) || c.type === 'DESCUENTO' || c.type === 'BONIFICACION') continue;
      if (c.type === 'MULTA_RESCISION' && serviceNames.has(c.type)) paid.services[c.type] = (paid.services[c.type] || 0) + amt;
      else if (RENT_TYPES.has(c.type)) paid.rent += amt;
      else if (c.type === 'IVA') paid.iva += amt;
      else if (c.type === 'PUNITORIOS') { if (!t.punitoryForgiven) paid.pun += amt; }
      else if (c.type === 'SOBREPAGO') paid.sobre += amt;
      else if (c.type === 'SERVICIOS_DEUDA') paid.svcDeuda += amt;
      else if (serviceNames.has(c.type)) paid.services[c.type] = (paid.services[c.type] || 0) + amt;
      else paid.unknown[c.type] = (paid.unknown[c.type] || 0) + amt;
    }
  }
  for (const k of Object.keys(paid)) if (typeof paid[k] === 'number') paid[k] = round2(paid[k]);
  return paid;
};

/**
 * Aplica `amount` en el orden del cobro (servicios en orden → alquiler → IVA) sobre `rem`
 * (se modifica). Devuelve lo aplicado a cada concepto y lo que sobró.
 */
const applyCascade = (rem, amount) => {
  let left = round2(Math.max(amount || 0, 0));
  const applied = { services: rem.services.map(() => 0), rent: 0, iva: 0 };
  rem.services.forEach((sv, i) => {
    const a = round2(Math.min(left, sv.amount));
    sv.amount = round2(sv.amount - a); applied.services[i] = a; left = round2(left - a);
  });
  const r = round2(Math.min(left, rem.rent)); rem.rent = round2(rem.rent - r); applied.rent = r; left = round2(left - r);
  const v = round2(Math.min(left, rem.iva)); rem.iva = round2(rem.iva - v); applied.iva = v; left = round2(left - v);
  return { applied, left };
};

/**
 * Cuánto falta de cada concepto del mes después de los recibos `transactions`.
 *
 * @param {object} record        rentAmount, services[...]
 * @param {Array}  transactions  [{amount, punitoryForgiven, concepts[{type, amount}]}]
 * @param {object} opts
 *   @param {number} opts.iva    IVA del mes
 * @returns {{ owed, paid, excess, remaining: { services: [{name, service, amount}], rent, iva, servicesTotal, total } }}
 */
const computeCoverage = (record, transactions, { iva = 0 } = {}) => {
  const owed = computeOwed(record, iva);
  const serviceNames = new Set(owed.services.map((s) => s.name));
  const discountNames = new Set((record.services || [])
    .filter((s) => DISCOUNT_CATS.has(s.conceptType?.category)).map((s) => s.conceptType?.name));
  const paid = sumConcepts(transactions, serviceNames, discountNames);

  // Lo que falta concepto por concepto, según los recibos. Varios servicios con el mismo
  // nombre se cubren en orden.
  const paidLeft = { ...paid.services };
  let excess = 0;
  const remServices = owed.services.map((sv) => {
    const p = Math.min(paidLeft[sv.name] || 0, sv.amount);
    paidLeft[sv.name] = round2((paidLeft[sv.name] || 0) - p);
    return { name: sv.name, service: sv.service, amount: round2(sv.amount - p) };
  });
  for (const v of Object.values(paidLeft)) excess += Math.max(v, 0);
  for (const v of Object.values(paid.unknown)) excess += Math.max(v, 0);
  const rentPaid = Math.min(paid.rent, owed.rent);
  excess += paid.rent - rentPaid;
  const rem = { services: remServices, rent: round2(owed.rent - rentPaid), iva: owed.iva };
  // SERVICIOS_DEUDA (servicios + IVA juntos, pagos de deuda) cubre servicios y después IVA.
  let svcDeuda = paid.svcDeuda;
  for (const sv of rem.services) { const a = Math.min(svcDeuda, sv.amount); sv.amount = round2(sv.amount - a); svcDeuda = round2(svcDeuda - a); }
  const ivaPaid = Math.min(paid.iva + svcDeuda, rem.iva);
  excess += paid.iva + svcDeuda - ivaPaid;
  rem.iva = round2(rem.iva - ivaPaid);
  // Plata ya entregada que no cubre ningún cargo vigente: sobrepagos y excedentes.
  excess = round2(excess + paid.sobre);
  const { left } = applyCascade(rem, excess);

  const servicesTotal = round2(rem.services.reduce((s, x) => s + x.amount, 0));
  return {
    owed,
    paid,
    excess,
    excessLeft: left, // plata entregada que sobra aun después de cubrir todo (sigue siendo a favor)
    remaining: { ...rem, servicesTotal, total: round2(servicesTotal + rem.rent + rem.iva) },
  };
};

module.exports = { computeCoverage, computeOwed, applyCascade, sumConcepts, RENT_TYPES, DISCOUNT_CATS };
