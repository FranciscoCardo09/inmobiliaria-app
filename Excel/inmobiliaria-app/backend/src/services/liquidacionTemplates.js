'use strict';

/**
 * Salidas de la Liquidación por fecha de pago: PDF, Word, HTML y Excel.
 *
 * Word, HTML y Excel dibujan el MISMO recuadro por contrato (`liquidacionBox`); todas usan los
 * mismos totales (`computeGrandTotalsPorFecha`). El PDF arma su recuadro con el formato de
 * noviembre a partir de la misma fila (ver la sección PDF). Ningún formato recalcula importes.
 *
 * Diseño Word/HTML (usuario, 2026-12-04): cada contrato es un recuadro con borde, encabezado
 * (dirección e inquilino; cobrado y deuda a la derecha), secciones "Pagos de <mes>" y "Deudas"
 * con los importes en columna y totales con raya. La lista de pagos (fecha / medio / monto) NO va
 * en el recuadro: va abajo, en "Pagos registrados".
 * El PDF parte de la Liquidación General de noviembre-2026 (usuario, 2026-12-13), con el mes
 * como ticket (usuario, 2026-12-16).
 */

const PDFDocument = require('pdfkit');
const ExcelJS = require('exceljs');
const {
  Document, Packer, Paragraph, TextRun, TabStopType, BorderStyle,
  Table, TableRow, TableCell, WidthType, ShadingType, AlignmentType,
} = require('docx');
const { liquidacionBox, liquidacionDisplayLines, computeGrandTotalsPorFecha } = require('./liquidacionPorFecha');
const { numeroATexto } = require('../utils/helpers');

const fmt = (amount, currency = 'ARS') => {
  if (amount == null) return '-';
  const p = currency === 'ARS' ? '$ ' : `${currency} `;
  return p + Number(amount).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
const fmtDate = (d) => (d ? new Date(d).toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' }) : '-');
const escHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const metodo = (m) => (m === 'TRANSFERENCIA' ? 'Transferencia' : m === 'EFECTIVO' ? 'Efectivo' : (m || ''));

const headerInfo = (rows) => {
  const first = rows.find((r) => r.empresa) || rows[0] || {};
  return { emp: first.empresa || {}, currency: first.currency || 'ARS', periodo: first.periodo || { label: '' } };
};

/** Resumen de honorarios de todos los contratos (gastos a mi cargo agrupados por concepto). */
const honorariosResumen = (rows) => {
  const conHon = rows.filter((r) => r.honorarios);
  if (!conHon.length) return null;
  const gastos = [];
  for (const r of conHon) {
    for (const g of r.honorarios.gastosAMiCargo || []) {
      const ex = gastos.find((x) => x.concepto === g.concepto);
      if (ex) ex.importe += g.importe; else gastos.push({ ...g });
    }
  }
  return {
    porcentaje: conHon[0].honorarios.porcentaje,
    base: r2(conHon.reduce((s, r) => s + (r.honorarios.baseHonorarios || 0), 0)),
    montoAlquiler: conHon.reduce((s, r) => s + (r.honorarios.montoAlquiler || 0), 0),
    gastos,
    total: conHon.reduce((s, r) => s + (r.honorariosCobrado || 0), 0),
  };
};

/** Todos los pagos del mes (efectivo del mismo día junto, transferencias aparte), por fecha. */
const todosLosPagos = (rows) => rows
  .flatMap((r) => r.pagos.map((p) => ({ ...p, inquilino: r.inquilino?.nombre, propiedad: r.propiedad?.direccion })))
  .sort((a, b) => new Date(a.fecha) - new Date(b.fecha));

const totalsLines = (t) => [
  ['Servicios cobrados', t.grandServiciosCobrado],
  ['IVA cobrado', t.grandIvaCobrado],
  ['Punitorios cobrados', t.grandPunitoriosCobrado],
  ['Saldo a favor generado', t.grandSaldoAFavorGenerado],
].filter(([, v]) => v > 0.005);

// ============================================================================
// PDF
// ============================================================================
//
// Diseño (usuario, 2026-12-13): IGUAL a la Liquidación General de noviembre-2026 (el
// generateLiquidacionAllPDF de pdfTemplates.js en 191b6aa^), elegido entre tres muestras.
// Cambios pedidos después (usuario, 2026-12-16): el mes del contrato se lee como un TICKET
// (`ticketDelMes`: total del mes − descuentos = total a pagar → cobrado neto → falta pagar) y
// honorarios tiene sección y recuadro propios. Se mantienen "Deudas acumuladas", "TOTAL SIN
// ABONAR" y "Cobrado de deudas anteriores" en azul. Después: barras negras de
// totales, honorarios una sola vez, "Pagos registrados" (fecha / inquilino / medio / monto) y
// los datos bancarios al final, en su propio recuadro.
// Sólo presentación: los importes salen de la fila (porMes, deudas) y de computeGrandTotalsPorFecha;
// las únicas sumas de acá son subtotales para mostrar (pagado + debe del mes, Σ deudas viejas,
// Σ cobrado de meses anteriores).

const AZUL = '#0066CC';
const ROJO = '#CC0000';
const r2 = (n) => Math.round(n * 100) / 100;

/** "Alquiler" → "Alquiler Noviembre 2026 (Mes 10)"; conserva el sufijo ("(ajuste 6,72%)"). */
const alquilerConPeriodo = (concepto, mes) => {
  if (!mes || !/^Alquiler\b/.test(concepto || '')) return concepto;
  return `Alquiler ${mes.periodLabel}${mes.mesContrato ? ` (Mes ${mes.mesContrato})` : ''}${concepto.slice('Alquiler'.length)}`;
};

/** Clave para juntar lo pagado y lo que falta de un mismo concepto en un solo renglón. */
const claveConcepto = (l) => (['IVA', 'PUNITORIOS', 'SALDO_A_FAVOR'].includes(l.tipo)
  ? l.tipo
  : `${l.tipo}|${String(l.concepto).replace(/ \((período|ajuste) .*$/, '')}`);

/**
 * El mes del reporte como TICKET (función pura; no calcula deudas ni pagos, sólo ordena los
 * renglones de la fila): cargos → total del mes − descuentos = total a pagar → cobrado neto →
 * falta pagar / a favor. Siempre: aPagar = cobrado − aFavor + despues + falta.
 * `despues`: lo que se pagó en meses siguientes (reporte de un mes viejo).
 * @returns {null | { cargos, total, rebajas, aPagar, cobrado, falta, aFavor, estado }}
 */
const ticketDelMes = (row) => {
  const isCur = (x) => x.periodMonth === row.periodo.mes && x.periodYear === row.periodo.anio;
  const pago = row.porMes.find(isCur);
  const deuda = row.deudas.find(isCur);
  if (!pago && !deuda) return null;
  const mes = pago || deuda;
  const juntos = new Map();
  const sumar = (l) => {
    const k = claveConcepto(l);
    const x = juntos.get(k);
    if (x) x.importe = r2(x.importe + l.importe); else juntos.set(k, { ...l });
  };
  (pago?.renglones || []).forEach(sumar);
  (deuda?.renglones || []).forEach(sumar);
  (mes.despues?.renglones || []).forEach(sumar);
  // Descuento que ningún renglón muestra (mes sin pagos, recibos viejos): el alquiler viene neto. Se
  // muestra entero y el descuento aparte, sólo si así da exactamente el alquiler del mes.
  const alq = [...juntos.values()].find((l) => l.tipo === 'ALQUILER');
  const desc = mes.descuentos || [];
  const sumaDesc = desc.reduce((t, d) => t + d.importe, 0);
  if (alq && desc.length && ![...juntos.values()].some((l) => l.tipo === 'DESCUENTO')
    && Math.abs(alq.importe - sumaDesc - mes.alquilerMes) <= 1) {
    alq.importe = r2(alq.importe - sumaDesc);
    for (const d of desc) sumar({ ...d, tipo: 'DESCUENTO' });
  }
  const lineas = [...juntos.values()].filter((l) => Math.abs(l.importe) >= 0.005);
  const cargos = lineas.filter((l) => l.importe > 0)
    .map((l) => ({ ...l, concepto: l.tipo === 'ALQUILER' ? alquilerConPeriodo(l.concepto, mes) : l.concepto }));
  const rebajas = lineas.filter((l) => l.importe < 0)
    .map((l) => ({ ...l, concepto: l.tipo === 'SALDO_A_FAVOR' ? 'Saldo a favor de un mes anterior' : l.concepto }));
  const suma = (ls) => r2(ls.reduce((t, l) => t + l.importe, 0));
  const aFavor = pago?.saldoAFavorGenerado || 0;
  const falta = deuda?.debe || 0;
  const despues = mes.despues?.subtotal || 0;
  return {
    cargos, total: suma(cargos), rebajas, aPagar: suma(lineas),
    cobrado: r2((pago?.subtotal || 0) + aFavor), falta, aFavor, despues,
    estado: !pago ? 'SIN_PAGAR' : deuda || despues > 1 ? 'PARCIAL' : 'COMPLETO',
  };
};

const textoConcepto = (l, mes) => (l.tipo === 'ALQUILER' ? alquilerConPeriodo(l.concepto, mes)
  : l.tipo === 'SALDO_A_FAVOR' ? 'Saldo a favor de un mes anterior' : l.concepto);

const ORDEN_TIPOS = ['ALQUILER', 'SERVICIO', 'IVA', 'PUNITORIOS', 'OTROS', 'DESCUENTO', 'SALDO_A_FAVOR'];
const posTipo = (t) => (ORDEN_TIPOS.includes(t) ? ORDEN_TIPOS.indexOf(t) : 4.5);

/**
 * Un mes anterior al del reporte, entero, como el ticket del mes actual (pedido del usuario
 * 2026-12-21): conceptos → TOTAL → YA PAGADO (lo pagado antes y en el mes del reporte) → DEBE.
 * Sólo ordena renglones de la fila: Σ antes = antes.subtotal, Σ pago = pago.subtotal,
 * Σ deuda = deuda.debe, así que total − ya pagado = debe siempre.
 */
const detalleMesViejo = (pago, deuda, C) => {
  const mes = deuda || pago;
  const juntos = new Map();
  const sumar = (l) => {
    if (Math.abs(l.importe) < 0.005) return;
    const k = claveConcepto(l);
    const x = juntos.get(k);
    if (x) x.importe = r2(x.importe + l.importe); else juntos.set(k, { ...l });
  };
  // La deuda primero: su rótulo es el vigente (días de punitorios a hoy).
  (deuda?.renglones || []).forEach(sumar);
  (pago?.renglones || []).forEach(sumar);
  (mes.antes?.renglones || []).forEach(sumar);
  const lineas = [...juntos.values()].filter((l) => Math.abs(l.importe) >= 0.005)
    .sort((x, y) => posTipo(x.tipo) - posTipo(y.tipo));
  const cargos = lineas.filter((l) => l.importe > 0);
  const rebajas = lineas.filter((l) => l.importe < 0);
  const suma = (ls) => r2(ls.reduce((t, l) => t + l.importe, 0));
  const yaPagado = r2((mes.antes?.subtotal || 0) + (pago?.subtotal || 0));
  const debe = deuda ? deuda.debe : 0;

  const out = [{ k: 'sub', text: mes.periodLabel }];
  for (const l of cargos) out.push({ k: 'line', ind: true, text: textoConcepto(l, mes), amount: l.importe });
  out.push({ k: 'subTotal', text: `TOTAL ${mes.periodLabel.toUpperCase()}`, amount: suma(cargos) });
  if (rebajas.length) {
    for (const l of rebajas) out.push({ k: 'line', ind: true, text: textoConcepto(l, mes), amount: l.importe, color: C.green });
    out.push({ k: 'subTotal', text: 'TOTAL A PAGAR', amount: suma(lineas) });
  }
  const estado = yaPagado <= 0.005 ? 'No pagó' : debe > 0.005 ? 'Pagó una parte' : 'Pagó completo';
  const tono = yaPagado <= 0.005 ? { color: C.red, bg: C.redBg } : debe > 0.005 ? { color: C.amber, bg: C.amberBg } : { color: C.green, bg: C.greenBg };
  out.push({ k: 'bandaChica', text: 'YA PAGADO', nota: estado, amount: yaPagado, ...tono });
  if (debe > 0.005) out.push({ k: 'falta', ind: true, text: `DEBE ${mes.periodLabel.toUpperCase()}`, amount: debe });
  if ((pago?.saldoAFavorGenerado || 0) > 0.005) out.push({ k: 'aFavor', ind: true, text: 'Pagó de más: le queda a favor', amount: pago.saldoAFavorGenerado });
  return out;
};

const ITEM_H = { sub: 16, subTotal: 18, bandaChica: 24, title: 17, title2: 25, line: 14, total: 19, banda: 28, falta: 20, aFavor: 20, blueTitle: 25, blueTotal: 18, cierre: 22 };

/** Encabezado y renglones del recuadro de un contrato. */
const tarjetaContrato = (row, P) => {
  const { C } = P;
  const isCur = (x) => x.periodMonth === row.periodo.mes && x.periodYear === row.periodo.anio;
  const t = ticketDelMes(row);
  const otherPaid = row.porMes.filter((m) => !isCur(m));
  const oldDebts = row.deudas.filter((d) => !isCur(d));

  const VERDE = { color: C.green, bg: C.greenBg };
  const AMBAR = { color: C.amber, bg: C.amberBg };
  const ROJIZO = { color: C.red, bg: C.redBg };
  let estado = null;
  if (t?.estado === 'PARCIAL') estado = { label: 'PAGO PARCIAL', ...AMBAR };
  else if (t?.estado === 'SIN_PAGAR') estado = { label: 'SIN ABONAR', ...ROJIZO };
  else if (oldDebts.length) estado = { label: 'DEBE MESES ANTERIORES', ...ROJIZO };
  else if (t) estado = { label: 'PAGO COMPLETO', ...VERDE };

  const items = [];
  if (t) {
    items.push({ k: 'title', text: `Liquidación ${row.periodo.label}` });
    for (const l of t.cargos) items.push({ k: 'line', text: l.concepto, amount: l.importe });
    items.push({ k: 'total', text: 'TOTAL DEL MES', amount: t.total });
    if (t.rebajas.length) {
      for (const l of t.rebajas) items.push({ k: 'line', text: l.concepto, amount: l.importe, color: C.green });
      items.push({ k: 'total', text: 'TOTAL A PAGAR', amount: t.aPagar });
    }
    const nota = { COMPLETO: 'Pagó completo', PARCIAL: 'Pagó una parte', SIN_PAGAR: 'No pagó' }[t.estado];
    const tono = { COMPLETO: VERDE, PARCIAL: AMBAR, SIN_PAGAR: ROJIZO }[t.estado];
    items.push({ k: 'banda', text: 'COBRADO NETO', nota, amount: t.cobrado, ...tono });
    if (t.despues > 0.005) items.push({ k: 'aFavor', text: 'Pagado en meses siguientes', amount: t.despues, color: C.dark });
    if (t.falta > 0.005) items.push({ k: 'falta', text: 'FALTA PAGAR', amount: t.falta });
    if (t.aFavor > 0.005) items.push({ k: 'aFavor', text: 'Pagó de más: le queda a favor', amount: t.aFavor });
  }
  // Deudas acumuladas: todo mes anterior que debe o que se pagó en el mes del reporte, en orden.
  const ym = (x) => x.periodYear * 12 + x.periodMonth;
  const viejos = [...new Set([...otherPaid, ...oldDebts].map(ym))].sort((a, b) => a - b);
  if (viejos.length) {
    items.push({ k: t ? 'title2' : 'title', text: 'Deudas acumuladas' });
    for (const k of viejos) {
      items.push(...detalleMesViejo(otherPaid.find((m) => ym(m) === k), oldDebts.find((d) => ym(d) === k), C));
    }
    const pagadoDeudas = r2(otherPaid.reduce((s, m) => s + m.subtotal + (m.saldoAFavorGenerado || 0), 0));
    if (pagadoDeudas > 0.005) items.push({ k: 'blueTotal', text: `Total pagado de deudas en ${row.periodo.label}`, amount: pagadoDeudas });
    items.push({ k: 'cierre', text: 'TOTAL DEUDA ACUMULADA', amount: r2(oldDebts.reduce((s, d) => s + d.debe, 0)), color: ROJO });
  }
  if (oldDebts.length && t?.falta > 0.005) items.push({ k: 'cierre', text: 'TOTAL SIN ABONAR (deudas + mes actual)', amount: row.totalAdeudado, color: ROJO });
  return { estado, items };
};

const drawBoxPDF = (doc, P, state, row, currency) => {
  const { C, PAGE, W, F } = P;
  const L = PAGE.margin;
  const c = tarjetaContrato(row, P);
  const h = 38 + c.items.reduce((s, it) => s + ITEM_H[it.k], 0) + 8;
  const fondo = PAGE.height - PAGE.margin - 2;
  // Un recuadro que no entra en una página entera (muchas deudas con su detalle) se corta y
  // sigue en la siguiente; si entra, se pasa entero a una hoja nueva como siempre.
  const hoja = fondo - PAGE.margin;
  // También se corta un recuadro grande (más de media hoja) que no entra en lo que queda, para
  // no dejar una página casi vacía.
  const partido = h > hoja || (state.y + h + 10 > fondo && h > hoja / 2 && fondo - state.y > 150);
  if (!partido && state.y + h + 10 > fondo) { doc.addPage(); state.y = PAGE.margin; }
  if (partido && state.y + 38 + 60 > fondo) { doc.addPage(); state.y = PAGE.margin; }
  const y = state.y;
  let tramo = y;
  if (!partido) {
    P.fillR(doc, L, y, W, h, C.white, 3);
    P.strokeR(doc, L, y, W, h, C.light, 0.6, 3);
  }

  const addr = [row.propiedad?.direccion, row.propiedad?.piso ? `Piso ${row.propiedad.piso}` : null, row.propiedad?.depto].filter(Boolean).join(', ');
  const una = { lineBreak: false, ellipsis: true, height: 10 };
  doc.font(F.b).fontSize(9.5).fillColor(C.black).text(addr, L + 12, y + 8, { width: W * 0.66, ...una });
  const dni = row.inquilino?.dni ? P.formatDocumento(row.inquilino.dni) : null;
  doc.font(F.r).fontSize(8).fillColor(C.medium)
    .text(`${row.inquilino?.nombre || ''}${dni?.formatted ? ` - ${dni.label}: ${dni.formatted}` : ''}`, L + 12, y + 21, { width: W * 0.66, ...una });
  if (c.estado) {
    doc.font(F.b).fontSize(7);
    const pw = doc.widthOfString(c.estado.label) + 14;
    P.fillR(doc, L + W - 12 - pw, y + 10, pw, 15, c.estado.bg, 3);
    P.strokeR(doc, L + W - 12 - pw, y + 10, pw, 15, c.estado.color, 0.4, 3);
    doc.fillColor(c.estado.color).text(c.estado.label, L + W - 5 - pw, y + 14.5, { lineBreak: false });
  }

  const raya = (yy, x = L + 12) => doc.strokeColor(C.line).lineWidth(0.5).moveTo(x, yy).lineTo(L + W - 12, yy).stroke();
  raya(y + 34);
  let iy = y + 40;
  const fila = (it, dy, { font = F.r, size = 8, color = C.dark, x = L + 12 } = {}) => {
    doc.font(font).fontSize(size).fillColor(color).text(it.text, x, iy + dy, { width: W * 0.66, ...una, height: size + 2 });
    const importe = it.amount < 0 ? `- ${fmt(-it.amount, currency)}` : fmt(it.amount, currency);
    if (it.amount != null) doc.text(importe, L + 12, iy + dy, { width: W - 34, align: 'right', lineBreak: false });
  };
  for (const it of c.items) {
    if (partido && iy + ITEM_H[it.k] + 8 > fondo) {
      P.strokeR(doc, L, tramo, W, iy + 4 - tramo, C.light, 0.6, 3);
      doc.addPage();
      tramo = PAGE.margin;
      iy = PAGE.margin + 8;
    }
    if (it.k === 'title' || it.k === 'title2') doc.font(F.b).fontSize(8.5).fillColor(C.black).text(it.text, L + 12, iy + (it.k === 'title2' ? 9 : 1));
    else if (it.k === 'line') fila(it, 0, { color: it.color || C.dark, x: it.ind === 2 ? L + 42 : it.ind ? L + 32 : L + 22 });
    else if (it.k === 'sub') fila({ text: it.text, amount: null }, 2, { font: F.b, color: C.black, x: L + 22 });
    else if (it.k === 'subTotal') { raya(iy + 1, L + 32); fila(it, 4, { font: F.b, color: it.color || C.dark, x: L + 32 }); }
    else if (it.k === 'total') { raya(iy, L + 22); fila(it, 4, { font: F.b, color: C.black, x: L + 22 }); }
    else if (it.k === 'banda') {
      P.fillR(doc, L + 12, iy + 2, W - 24, 22, it.bg, 3);
      fila({ text: it.text, amount: it.amount }, 8, { font: F.b, size: 10, color: it.color, x: L + 22 });
      doc.font(F.b).fontSize(10);
      const x = L + 22 + doc.widthOfString(it.text) + 10;
      doc.font(F.r).fontSize(8).text(it.nota, x, iy + 9.5, { lineBreak: false });
    } else if (it.k === 'bandaChica') {
      P.fillR(doc, L + 22, iy + 3, W - 34, 18, it.bg, 3);
      fila({ text: it.text, amount: it.amount }, 8, { font: F.b, size: 8.5, color: it.color, x: L + 32 });
      doc.font(F.b).fontSize(8.5);
      const x = L + 32 + doc.widthOfString(it.text) + 10;
      doc.font(F.r).fontSize(7.5).text(it.nota, x, iy + 8.5, { lineBreak: false });
    } else if (it.k === 'falta') fila(it, 4, { font: F.b, size: it.ind ? 8.5 : 9, color: ROJO, x: it.ind ? L + 32 : L + 22 });
    else if (it.k === 'aFavor') fila(it, 4, { font: F.b, color: it.color || AZUL, x: it.ind ? L + 32 : L + 22 });
    else if (it.k === 'blueTitle') doc.font(F.b).fontSize(8).fillColor(AZUL).text(it.text, L + 12, iy + 9, { width: W - 24 });
    else if (it.k === 'blueTotal') fila(it, 2, { font: F.b, color: AZUL, x: L + 22 });
    else if (it.k === 'cierre') { raya(iy + 2); fila(it, 8, { font: F.b, size: 9, color: it.color || C.black }); }
    iy += ITEM_H[it.k];
  }
  if (partido) {
    P.strokeR(doc, L, tramo, W, iy + 8 - tramo, C.light, 0.6, 3);
    state.y = iy + 18;
  } else state.y = y + h + 10;
};

/** Recuadro de honorarios: sobre qué se calcula, el porcentaje, los gastos y el total. */
const drawHonorariosPDF = (doc, P, state, hr, currency, ensure) => {
  const { C, PAGE, W, F } = P;
  const L = PAGE.margin;
  const FILA = 20; const TOTAL_H = 46;
  const filas = [];
  if (hr.porcentaje > 0) {
    filas.push({ text: 'Base de cálculo (alquileres y punitorios cobrados)', amount: hr.base });
    filas.push({ text: `Honorarios de administración (${hr.porcentaje}%)`, amount: hr.montoAlquiler, bold: true });
  }
  if (hr.gastos.length) {
    filas.push({ text: 'Gastos a cargo', titulo: true });
    for (const g of hr.gastos) filas.push({ text: g.concepto, amount: g.importe, sangria: true });
  }
  const h = 8 + filas.length * FILA + 6 + TOTAL_H;
  ensure(24 + h + 14);
  state.y = P.drawSection(doc, state.y + 6, 'Honorarios');
  const y = state.y;
  P.fillR(doc, L, y, W, h, C.white, 3);
  let fy = y + 8;
  filas.forEach((f, i) => {
    const font = f.bold || f.titulo ? F.b : F.r;
    doc.font(font).fontSize(9).fillColor(f.bold || f.titulo ? C.black : C.dark)
      .text(f.text, L + (f.sangria ? 26 : 14), fy + 6, { width: W * 0.66, lineBreak: false, ellipsis: true, height: 11 });
    if (!f.titulo) doc.text(fmt(f.amount, currency), L + 14, fy + 6, { width: W - 28, align: 'right', lineBreak: false });
    fy += FILA;
    if (i < filas.length - 1 && !f.titulo) doc.strokeColor(C.line).lineWidth(0.4).moveTo(L + 14, fy).lineTo(L + W - 14, fy).stroke();
  });
  fy += 6;
  P.fillR(doc, L, fy, W, TOTAL_H, C.cloud, 3);
  doc.strokeColor(C.black).lineWidth(0.8).moveTo(L, fy).lineTo(L + W, fy).stroke();
  doc.font(F.b).fontSize(11).fillColor(C.black).text('TOTAL HONORARIOS', L + 14, fy + 10, { lineBreak: false });
  doc.fontSize(13).text(fmt(hr.total, currency), L + 14, fy + 9, { width: W - 28, align: 'right', lineBreak: false });
  doc.font(F.r).fontSize(8).fillColor(C.medium).text(`Son: ${numeroATexto(hr.total)}`, L + 14, fy + 29, { width: W - 28, lineBreak: false, ellipsis: true, height: 10 });
  P.strokeR(doc, L, y, W, h, C.light, 0.6, 3);
  state.y = y + h + 16;
};

const generateLiquidacionAllPDF = (rows) => {
  const { _pdf: P } = require('./pdfTemplates');
  const { C, PAGE, W, F } = P;
  const { emp, currency, periodo } = headerInfo(rows);
  const t = computeGrandTotalsPorFecha(rows);
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: PAGE.margin, bufferPages: true });
    const buf = [];
    doc.on('data', (c) => buf.push(c));
    doc.on('end', () => resolve(Buffer.concat(buf)));
    doc.on('error', reject);

    const L = PAGE.margin;
    const state = { y: P.drawHeader(doc, emp) };
    const ensure = (h) => { if (state.y + h > PAGE.height - PAGE.margin - 2) { doc.addPage(); state.y = PAGE.margin; } };
    const amountAt = (txt, yy) => doc.text(txt, L + 12, yy, { width: W - 24, align: 'right' });

    state.y = P.drawTitle(doc, state.y, 'Liquidación General', periodo.label);
    state.y = P.drawMetrics(doc, state.y, [
      { label: 'Propiedades', value: String(rows.length) },
      { label: 'Cobrado', value: fmt(t.grandTotal, currency) },
    ]);

    // ── Detalle por propiedad ──
    state.y = P.drawSection(doc, state.y, 'Detalle por Propiedad');
    for (const row of rows) drawBoxPDF(doc, P, state, row, currency);

    // ── Totales ──
    const punitorios = t.grandPunitoriosCobrado > 0.005;
    ensure(34 * 2 + 30 + (punitorios ? 13 : 0) + 60);
    const bar = (label, value) => {
      state.y += 4;
      P.fillR(doc, L, state.y, W, 34, C.black, 0);
      doc.font(F.b).fontSize(11).fillColor(C.white).text(label, L + 14, state.y + 10);
      doc.text(fmt(value, currency), L + 14, state.y + 10, { width: W - 28, align: 'right' });
      state.y += 38;
      doc.font(F.r).fontSize(8).fillColor(C.dark).text(`Son: ${numeroATexto(value)}`, L + 4, state.y, { width: W - 8 });
      state.y += 11;
    };
    const banda = (label, value, color, bg, border) => {
      P.fillR(doc, L, state.y, W, 26, bg, 0);
      P.strokeR(doc, L, state.y, W, 26, border, 0.5, 0);
      doc.font(F.b).fontSize(9).fillColor(color).text(label, L + 14, state.y + 7);
      doc.text(fmt(value, currency), L + 14, state.y + 7, { width: W - 28, align: 'right' });
      state.y += 28;
    };
    bar('TOTAL ALQUILERES COBRADOS', t.grandAlquilerCobrado);
    if (punitorios) {
      doc.font(F.r).fontSize(8).fillColor(C.medium).text('Punitorios cobrados', L + 4, state.y, { width: W * 0.6 });
      doc.fillColor(C.dark).text(fmt(t.grandPunitoriosCobrado, currency), L + 4, state.y, { width: W - 8, align: 'right' });
      state.y += 11;
    }
    bar('TOTAL COBRADO', t.grandTotal);
    if (t.grandAdeudado > 0.005) banda('TOTAL PENDIENTE', t.grandAdeudado, ROJO, '#FFF0F0', '#FFCCCC');
    if (t.grandSaldoAFavorGenerado > 0.005) banda('TOTAL SALDO A FAVOR', t.grandSaldoAFavorGenerado, AZUL, '#F0F8FF', '#A0D0FF');
    state.y += 6;

    // ── Honorarios (una sola vez) ──
    const hr = honorariosResumen(rows);
    if (hr) drawHonorariosPDF(doc, P, state, hr, currency, ensure);

    // ── Pagos registrados ──
    const pagos = todosLosPagos(rows);
    if (pagos.length) {
      ensure(80);
      state.y = P.drawSection(doc, state.y, 'Pagos Registrados');
      state.y = P.drawTable(doc, state.y, ['Fecha', 'Inquilino', 'Medio', 'Monto'],
        pagos.map((p) => [fmtDate(p.fecha), p.inquilino || '-', metodo(p.metodo), fmt(p.monto, currency)]),
        { colWidths: [W * 0.18, W * 0.34, W * 0.2, W * 0.28], fontSize: 8, headerFontSize: 7, colAligns: ['left', 'left', 'left', 'right'] });
      const resumen = [
        ['Total Pagado:', t.grandTotal, C.black, true],
        ...(t.grandAdeudado > 0.005 ? [['Total Pendiente:', t.grandAdeudado, ROJO, false]] : []),
        ...(t.grandSaldoAFavorGenerado > 0.005 ? [['Saldo a Favor:', t.grandSaldoAFavorGenerado, AZUL, false]] : []),
      ];
      const sumH = 10 + resumen.length * 18;
      ensure(sumH + 12);
      state.y += 8;
      P.fillR(doc, L, state.y, W, sumH, C.snow, 0);
      P.strokeR(doc, L, state.y, W, sumH, C.line, 0.5, 0);
      let sy = state.y + 8;
      for (const [k, v, color, bold] of resumen) {
        doc.font(bold ? F.b : F.r).fontSize(9).fillColor(color).text(k, L + 12, sy);
        doc.font(F.b); amountAt(fmt(v, currency), sy);
        sy += 18;
      }
      state.y += sumH + 10;
    }

    // ── Datos para transferencia de honorarios: al final, en su recuadro ──
    const b = emp.banco || {};
    if (b.cbu || b.alias) {
      ensure(120);
      state.y = P.drawSection(doc, state.y + 8, 'Datos para Transferencia de Honorarios');
      const datos = [['Banco', b.nombre], ['Titular', b.titular], ['CUIT', b.cuit], ['Tipo Cuenta', b.tipoCuenta],
        ['N° Cuenta', b.numeroCuenta], ['CBU', b.cbu], ['Alias', b.alias]].filter(([, v]) => v);
      const bankH = datos.length * 16 + 12;
      P.fillR(doc, L, state.y, W, bankH, C.snow);
      P.strokeR(doc, L, state.y, W, bankH, C.line, 0.5);
      let by = state.y + 8;
      for (const [k, v] of datos) {
        doc.font(F.r).fontSize(8).fillColor(C.dark).text(`${k}:`, L + 12, by);
        doc.font(F.b).fontSize(8).fillColor(C.black).text(v, L + 100, by);
        by += 16;
      }
      state.y += bankH + 10;
    }

    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) { doc.switchToPage(i); P.drawFooter(doc, emp, i + 1); }
    doc.end();
  });
};
const generateLiquidacionPDF = (row) => generateLiquidacionAllPDF([row]);

// ============================================================================
// WORD
// ============================================================================

const generateLiquidacionAllDOCX = async (rows) => {
  const { emp, currency, periodo } = headerInfo(rows);
  const t = computeGrandTotalsPorFecha(rows);
  const RIGHT = 9000;
  const run = (text, o = {}) => new TextRun({ text, font: 'Arial', size: 18, ...o });
  const para = (runs, opts = {}) => new Paragraph({ children: runs, tabStops: [{ type: TabStopType.RIGHT, position: RIGHT }], spacing: { after: 30 }, ...opts });
  const NONE = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
  const LINE = { style: BorderStyle.SINGLE, size: 4, color: 'BFBFBF' };
  const THIN = { style: BorderStyle.SINGLE, size: 2, color: 'E0E0E0' };
  const cell = (children, o = {}) => new TableCell({
    children: Array.isArray(children) ? children : [children],
    borders: { top: NONE, bottom: NONE, left: NONE, right: NONE, ...(o.borders || {}) },
    margins: { top: 40, bottom: 40, left: 160, right: 160 },
    ...(o.shading ? { shading: { type: ShadingType.CLEAR, color: 'auto', fill: o.shading } } : {}),
    ...(o.columnSpan ? { columnSpan: o.columnSpan } : {}),
  });
  const right = (text, o = {}) => new Paragraph({ alignment: AlignmentType.RIGHT, children: [run(text, o)] });
  const left = (text, o = {}, indent = 0) => new Paragraph({ indent: { left: indent }, children: [run(text, o)] });
  const twoCol = (l, r, o = {}) => new TableRow({ children: [cell(l, o.left || {}), cell(r, o.right || {})] });

  const ch = [];
  ch.push(para([run((emp.nombre || 'Inmobiliaria').toUpperCase(), { bold: true, size: 28 })]));
  const contact = [emp.email, emp.telefono, emp.direccion].filter(Boolean).join(' | ');
  if (contact) ch.push(para([run(contact, { size: 16, color: '666666' })]));
  ch.push(para([run('LIQUIDACIÓN', { bold: true, size: 26 }), run(`   Pagos con fecha en ${periodo.label}`, { size: 20, color: '666666' })],
    { border: { top: { style: BorderStyle.SINGLE, size: 6, color: '000000' } }, spacing: { before: 120, after: 200 } }));

  for (const row of rows) {
    const box = liquidacionBox(row);
    const trs = [];
    trs.push(twoCol(
      [left(box.titulo, { bold: true, size: 20 }), left(box.subtitulo, { size: 16, color: '666666' })],
      [right('COBRADO EN EL MES', { size: 13, color: '666666' }), right(fmt(box.cobrado, currency), { bold: true, size: 20 }),
        ...(box.debe > 0.005 ? [right(`Debe ${fmt(box.debe, currency)}`, { size: 15, color: 'B91C1C' })] : [])],
      { left: { shading: 'F2F2F2', borders: { bottom: LINE } }, right: { shading: 'F2F2F2', borders: { bottom: LINE } } },
    ));
    box.secciones.forEach((sec, si) => {
      const top = si > 0 ? { top: LINE } : {};
      trs.push(new TableRow({ children: [cell(left(sec.titulo.toUpperCase(), { bold: true, size: 14, color: '333333' }), { columnSpan: 2, borders: top })] }));
      if (sec.vacio) trs.push(new TableRow({ children: [cell(left(sec.vacio, { italics: true, size: 16, color: '666666' }, 200), { columnSpan: 2 })] }));
      for (const g of sec.grupos) {
        trs.push(new TableRow({ children: [cell(left(g.titulo, { bold: true, size: 17 }, 200), { columnSpan: 2, borders: { bottom: THIN } })] }));
        for (const l of g.lineas) trs.push(twoCol(left(l.concepto, { size: 16 }, 500), right(fmt(l.importe, currency), { size: 16 })));
        if (g.pie) trs.push(twoCol(left(g.pie.texto, { bold: true, size: 16, color: 'B91C1C' }, 500), right(fmt(g.pie.importe, currency), { bold: true, size: 16, color: 'B91C1C' }), { right: { borders: { top: THIN } } }));
      }
      if (sec.total) {
        const col = sec.total.deuda ? 'B91C1C' : '000000';
        const b = { borders: { top: { style: BorderStyle.SINGLE, size: 6, color: '333333' } } };
        trs.push(twoCol(left(sec.total.texto, { bold: true, size: 18, color: col }), right(fmt(sec.total.importe, currency), { bold: true, size: 18, color: col }), { left: b, right: b }));
        if (sec.nota) trs.push(new TableRow({ children: [cell(left(`${sec.nota.texto} ${fmt(sec.nota.importe, currency)}`, { italics: true, size: 15, color: '666666' }), { columnSpan: 2 })] }));
      }
    });
    if (box.honorarios) {
      const h = box.honorarios;
      trs.push(new TableRow({ children: [cell(left('HONORARIOS', { bold: true, size: 14, color: '333333' }), { columnSpan: 2, borders: { top: LINE } })] }));
      if (h.porcentaje > 0) trs.push(twoCol(left(`Honorarios ${h.porcentaje}% sobre ${fmt(h.baseHonorarios, currency)}`, { size: 16 }, 200), right(fmt(h.montoAlquiler, currency), { size: 16 })));
      for (const g of h.gastosAMiCargo) trs.push(twoCol(left(g.concepto, { size: 16 }, 200), right(fmt(g.importe, currency), { size: 16 })));
      trs.push(twoCol(left('Total honorarios', { bold: true, size: 16 }, 200), right(fmt(h.monto, currency), { bold: true, size: 16 })));
    }
    ch.push(new Table({
      rows: trs,
      width: { size: 100, type: WidthType.PERCENTAGE },
      columnWidths: [6500, 2900],
      borders: { top: LINE, bottom: LINE, left: LINE, right: LINE, insideHorizontal: NONE, insideVertical: NONE },
    }));
    ch.push(new Paragraph({ spacing: { after: 200 }, children: [] }));
  }

  const big = (label, v) => {
    ch.push(para([run(label, { bold: true, size: 22, color: 'FFFFFF' }), run(`\t${fmt(v, currency)}`, { bold: true, size: 22, color: 'FFFFFF' })],
      { shading: { type: ShadingType.CLEAR, color: 'auto', fill: '000000' }, spacing: { before: 200, after: 40 } }));
    ch.push(para([run(`Son: ${numeroATexto(v)}`, { italics: true, size: 16 })]));
  };
  big('TOTAL COBRADO EN EL MES', t.grandTotal);
  big('TOTAL ALQUILERES COBRADOS', t.grandAlquilerCobrado);
  for (const [k, v] of totalsLines(t)) ch.push(para([run(k, { size: 16 }), run(`\t${fmt(v, currency)}`, { size: 16 })]));
  if (t.grandAdeudado > 0) ch.push(para([run(`Total adeudado (${t.conDeuda} contrato/s)`, { bold: true, size: 18, color: 'B91C1C' }), run(`\t${fmt(t.grandAdeudado, currency)}`, { bold: true, size: 18, color: 'B91C1C' })]));
  const hr = honorariosResumen(rows);
  if (hr) {
    ch.push(para([run('HONORARIOS TOTALES', { bold: true, size: 18 })], { spacing: { before: 160 } }));
    if (hr.porcentaje > 0) ch.push(para([run(`Honorarios alquiler (${hr.porcentaje}%)`, { size: 16 }), run(`\t${fmt(hr.montoAlquiler, currency)}`, { size: 16 })]));
    for (const g of hr.gastos) ch.push(para([run(g.concepto, { size: 16 }), run(`\t${fmt(g.importe, currency)}`, { size: 16 })]));
    ch.push(para([run('TOTAL HONORARIOS', { bold: true, size: 18 }), run(`\t${fmt(hr.total, currency)}`, { bold: true, size: 18 })]));
  }
  const pagos = todosLosPagos(rows);
  if (pagos.length) {
    ch.push(para([run('PAGOS REGISTRADOS', { bold: true, size: 18 })], { spacing: { before: 200 } }));
    const hdr = (txt, alignRight) => cell(new Paragraph({ alignment: alignRight ? AlignmentType.RIGHT : AlignmentType.LEFT, children: [run(txt, { bold: true, size: 14, color: '666666' })] }), { borders: { bottom: LINE } });
    const c = (txt, alignRight) => cell(new Paragraph({ alignment: alignRight ? AlignmentType.RIGHT : AlignmentType.LEFT, children: [run(txt, { size: 15 })] }), { borders: { bottom: THIN } });
    const trs = [new TableRow({ children: [hdr('FECHA'), hdr('INQUILINO'), hdr('PROPIEDAD'), hdr('MEDIO'), hdr('MONTO', true)] })];
    for (const p of pagos) trs.push(new TableRow({ children: [c(fmtDate(p.fecha)), c(p.inquilino || ''), c(p.propiedad || ''), c(metodo(p.metodo)), c(fmt(p.monto, currency), true)] }));
    trs.push(new TableRow({ children: [cell(left('Total pagado', { bold: true, size: 16 }), { columnSpan: 4 }), cell(right(fmt(t.grandTotal, currency), { bold: true, size: 16 }))] }));
    ch.push(new Table({ rows: trs, width: { size: 100, type: WidthType.PERCENTAGE }, borders: { top: NONE, bottom: NONE, left: NONE, right: NONE, insideHorizontal: NONE, insideVertical: NONE } }));
  }
  const doc = new Document({ sections: [{ properties: { page: { margin: { top: 900, bottom: 900, left: 1000, right: 1000 } } }, children: ch }] });
  return Packer.toBuffer(doc);
};
const generateLiquidacionDOCX = (row) => generateLiquidacionAllDOCX([row]);

// ============================================================================
// HTML
// ============================================================================

const boxHTML = (box, currency) => {
  const tr = (l, r, style = '', lStyle = '') => `<tr><td style="padding:3px 14px;${lStyle}${style}">${l}</td><td style="padding:3px 14px;text-align:right;white-space:nowrap;${style}">${r}</td></tr>`;
  let html = `<table style="width:100%;border-collapse:separate;border-spacing:0;border:1px solid #BFBFBF;border-radius:6px;overflow:hidden;margin-bottom:14px;page-break-inside:avoid;font-size:9pt">
  <tr style="background:#F2F2F2"><td style="padding:9px 14px;border-bottom:1px solid #BFBFBF"><strong style="font-size:10.5pt">${escHtml(box.titulo)}</strong><br><span style="color:#666">${escHtml(box.subtitulo)}</span></td>
  <td style="padding:9px 14px;text-align:right;border-bottom:1px solid #BFBFBF;white-space:nowrap"><span style="font-size:7pt;color:#666;letter-spacing:.5px">COBRADO EN EL MES</span><br><strong style="font-size:10.5pt">${fmt(box.cobrado, currency)}</strong>${box.debe > 0.005 ? `<br><span style="font-size:8pt;color:#B91C1C">Debe ${fmt(box.debe, currency)}</span>` : ''}</td></tr>`;
  box.secciones.forEach((sec, si) => {
    html += `<tr><td colspan="2" style="padding:10px 14px 4px;font-size:7.5pt;font-weight:bold;letter-spacing:.8px;color:#333;${si > 0 ? 'border-top:1px solid #D9D9D9' : ''}">${escHtml(sec.titulo.toUpperCase())}</td></tr>`;
    if (sec.vacio) html += `<tr><td colspan="2" style="padding:2px 20px 8px;font-style:italic;color:#666">${escHtml(sec.vacio)}</td></tr>`;
    for (const g of sec.grupos) {
      html += `<tr><td colspan="2" style="padding:6px 20px 2px"><strong>${escHtml(g.titulo)}</strong><div style="border-bottom:1px solid #E6E6E6;margin-top:2px"></div></td></tr>`;
      for (const l of g.lineas) html += tr(escHtml(l.concepto), fmt(l.importe, currency), 'color:#333', 'padding-left:32px;');
      if (g.pie) html += tr(escHtml(g.pie.texto), fmt(g.pie.importe, currency), 'font-weight:bold;color:#B91C1C', 'padding-left:32px;');
    }
    if (sec.total) {
      html += tr(escHtml(sec.total.texto), fmt(sec.total.importe, currency), `font-weight:bold;font-size:9.5pt;border-top:1.5px solid #333;color:${sec.total.deuda ? '#B91C1C' : '#000'}`);
      if (sec.nota) html += `<tr><td colspan="2" style="padding:0 14px 8px;font-style:italic;font-size:8pt;color:#666">${escHtml(sec.nota.texto)} ${fmt(sec.nota.importe, currency)}</td></tr>`;
    }
  });
  if (box.honorarios) {
    const h = box.honorarios;
    html += '<tr><td colspan="2" style="padding:10px 14px 4px;font-size:7.5pt;font-weight:bold;letter-spacing:.8px;color:#333;border-top:1px solid #D9D9D9">HONORARIOS</td></tr>';
    if (h.porcentaje > 0) html += tr(`Honorarios ${h.porcentaje}% sobre ${fmt(h.baseHonorarios, currency)}`, fmt(h.montoAlquiler, currency), '', 'padding-left:20px;');
    for (const g of h.gastosAMiCargo) html += tr(escHtml(g.concepto), fmt(g.importe, currency), '', 'padding-left:20px;');
    html += tr('Total honorarios', fmt(h.monto, currency), 'font-weight:bold', 'padding-left:20px;');
  }
  return `${html}<tr><td colspan="2" style="height:6px"></td></tr></table>`;
};

const generateLiquidacionAllHTML = (rows) => {
  const { emp, currency, periodo } = headerInfo(rows);
  const t = computeGrandTotalsPorFecha(rows);
  const row2 = (label, value, style = '') => `<tr><td style="padding:3px 8px;${style}">${label}</td><td style="padding:3px 8px;text-align:right;white-space:nowrap;${style}">${value}</td></tr>`;
  const hr = honorariosResumen(rows);
  const big = (label, v) => `<div style="background:#000;color:#fff;padding:8px 10px;margin-top:12px;display:flex;justify-content:space-between"><strong>${label}</strong><strong>${fmt(v, currency)}</strong></div><p style="font-size:8pt;font-style:italic;margin:4px 0">Son: ${escHtml(numeroATexto(v))}</p>`;
  const pagos = todosLosPagos(rows);
  const th = (x, r) => `<th style="text-align:${r ? 'right' : 'left'};padding:4px 8px;font-size:7.5pt;color:#666;border-bottom:1px solid #BFBFBF">${x}</th>`;
  const td = (x, r) => `<td style="text-align:${r ? 'right' : 'left'};padding:3px 8px;border-bottom:1px solid #EEE;white-space:nowrap">${x}</td>`;
  return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><title>Liquidación - ${escHtml(periodo.label)}</title></head>
<body style="margin:20mm;font-family:Arial,sans-serif;color:#000;max-width:740px">
<div style="border-bottom:2px solid #000;padding-bottom:8px;margin-bottom:16px"><h1 style="font-size:14pt;margin:0">${escHtml(emp.nombre || 'Inmobiliaria')}</h1>
<p style="font-size:8pt;color:#666;margin:4px 0">${escHtml([emp.email, emp.telefono, emp.direccion].filter(Boolean).join(' | '))}</p></div>
<h2 style="font-size:13pt;letter-spacing:1.5px;margin:0 0 4px">LIQUIDACIÓN</h2>
<p style="font-size:9pt;color:#666;margin:0 0 14px">Pagos con fecha en ${escHtml(periodo.label)} · ${rows.length} contrato(s)</p>
${rows.map((r) => boxHTML(liquidacionBox(r), currency)).join('\n')}
${big('TOTAL COBRADO EN EL MES', t.grandTotal)}
${big('TOTAL ALQUILERES COBRADOS', t.grandAlquilerCobrado)}
<table style="width:100%;font-size:9pt">${totalsLines(t).map(([k, v]) => row2(k, fmt(v, currency))).join('')}
${t.grandAdeudado > 0 ? row2(`Total adeudado (${t.conDeuda} contrato/s)`, fmt(t.grandAdeudado, currency), 'font-weight:bold;color:#B91C1C') : ''}</table>
${hr ? `<h3 style="font-size:10pt;margin-top:14px">HONORARIOS TOTALES</h3><table style="width:100%;font-size:9pt">${hr.porcentaje > 0 ? row2(`Honorarios alquiler (${hr.porcentaje}%)`, fmt(hr.montoAlquiler, currency)) : ''}${hr.gastos.map((g) => row2(escHtml(g.concepto), fmt(g.importe, currency))).join('')}${row2('TOTAL HONORARIOS', fmt(hr.total, currency), 'font-weight:bold')}</table>` : ''}
${pagos.length ? `<h3 style="font-size:10pt;margin-top:16px">PAGOS REGISTRADOS</h3><table style="width:100%;border-collapse:collapse;font-size:8.5pt"><tr>${th('FECHA')}${th('INQUILINO')}${th('PROPIEDAD')}${th('MEDIO')}${th('MONTO', true)}</tr>${pagos.map((p) => `<tr>${td(fmtDate(p.fecha))}${td(escHtml(p.inquilino || ''))}${td(escHtml(p.propiedad || ''))}${td(metodo(p.metodo))}${td(fmt(p.monto, currency), true)}</tr>`).join('')}<tr><td colspan="4" style="padding:5px 8px;font-weight:bold">Total pagado</td><td style="padding:5px 8px;text-align:right;font-weight:bold">${fmt(t.grandTotal, currency)}</td></tr></table>` : ''}
</body></html>`;
};
const generateLiquidacionHTML = (row) => generateLiquidacionAllHTML([row]);

// ============================================================================
// EXCEL
// ============================================================================

const generateLiquidacionExcel = async (rows) => {
  const { emp, periodo } = headerInfo(rows);
  const t = computeGrandTotalsPorFecha(rows);
  const wb = new ExcelJS.Workbook();
  wb.creator = emp.nombre || 'Inmobiliaria';
  wb.created = new Date();
  const MONEY = '#,##0.00';
  const head = (ws, cols) => {
    const r = ws.addRow(cols);
    r.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    r.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF333333' } }; });
  };

  const res = wb.addWorksheet('Resumen');
  res.addRow([`LIQUIDACIÓN — pagos con fecha en ${periodo.label}`]).font = { bold: true, size: 13 };
  res.addRow([]);
  head(res, ['Propiedad', 'Inquilino', 'Cobrado en el mes', 'Alquiler', 'Servicios', 'IVA', 'Punitorios', 'Saldo a favor generado', 'Adeudado', 'Honorarios']);
  for (const r of rows) {
    res.addRow([r.propiedad?.direccion, r.inquilino?.nombre, r.totalCobrado, r.cobrado.alquilerHonorarios ?? r.cobrado.alquiler,
      r.cobrado.servicios, r.cobrado.iva, r.cobrado.punitorios, r.saldoAFavorGenerado, r.totalAdeudado, r.honorariosCobrado]);
  }
  const tot = res.addRow(['TOTAL', '', t.grandTotal, t.grandAlquilerCobrado, t.grandServiciosCobrado, t.grandIvaCobrado,
    t.grandPunitoriosCobrado, t.grandSaldoAFavorGenerado, t.grandAdeudado, t.grandHonorarios]);
  tot.font = { bold: true };
  res.columns = [{ width: 32 }, { width: 28 }, ...Array(8).fill({ width: 16 })];
  for (let c = 3; c <= 10; c++) res.getColumn(c).numFmt = MONEY;
  res.addRow([]);
  res.addRow(['Son (total cobrado):', numeroATexto(t.grandTotal)]);
  res.addRow(['Son (alquileres cobrados):', numeroATexto(t.grandAlquilerCobrado)]);

  const det = wb.addWorksheet('Detalle');
  head(det, ['Propiedad', 'Inquilino', 'Sección', 'Mes', 'Concepto', 'Importe']);
  for (const r of rows) {
    let seccion = ''; let mes = '';
    for (const ln of liquidacionDisplayLines(r)) {
      if (ln.kind === 'contrato') continue;
      if (ln.kind === 'seccion') { seccion = ln.text; mes = ''; continue; }
      if (ln.kind === 'mes') { mes = ln.text; continue; }
      det.addRow([r.propiedad?.direccion, r.inquilino?.nombre, seccion, mes, ln.text, ln.importe ?? null]);
    }
  }
  det.columns = [{ width: 32 }, { width: 28 }, { width: 20 }, { width: 16 }, { width: 46 }, { width: 16 }];
  det.getColumn(6).numFmt = MONEY;

  const pg = wb.addWorksheet('Pagos');
  head(pg, ['Fecha', 'Inquilino', 'Propiedad', 'Medio', 'Monto']);
  for (const p of todosLosPagos(rows)) pg.addRow([fmtDate(p.fecha), p.inquilino, p.propiedad, metodo(p.metodo), p.monto]);
  pg.addRow(['Total pagado', '', '', '', t.grandTotal]).font = { bold: true };
  pg.columns = [{ width: 12 }, { width: 28 }, { width: 32 }, { width: 14 }, { width: 16 }];
  pg.getColumn(5).numFmt = MONEY;

  return wb.xlsx.writeBuffer();
};

module.exports = {
  ticketDelMes,
  generateLiquidacionAllPDF, generateLiquidacionPDF,
  generateLiquidacionAllDOCX, generateLiquidacionDOCX,
  generateLiquidacionAllHTML, generateLiquidacionHTML,
  generateLiquidacionExcel,
};
