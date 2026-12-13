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
 * El PDF es igual a la Liquidación General de noviembre-2026 (usuario, 2026-12-13).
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
// Lo único nuevo es el renglón "Alquiler <mes> (Mes N)". Por contrato: estado (PAGO PARCIAL /
// SIN ABONAR / SALDO A FAVOR), "Deudas Acumuladas" de meses anteriores, "Liquidación Actual",
// "TOTAL SIN ABONAR" y "Cobrado de deudas anteriores" en azul. Después: barras negras de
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

const ITEM_H = { title: 15, line: 15, total: 20, sinAbonar: 18, blueTitle: 23, blueTotal: 18 };

/** Encabezado y renglones del recuadro de un contrato, como en noviembre. */
const tarjetaNoviembre = (row, P, currency) => {
  const { C } = P;
  const { mes: cm, anio: cy } = row.periodo;
  const isCur = (x) => x.periodMonth === cm && x.periodYear === cy;
  const curPaid = row.porMes.find(isCur);
  const otherPaid = row.porMes.filter((m) => !isCur(m));
  const curDebt = row.deudas.find(isCur);
  const oldDebts = row.deudas.filter((d) => !isCur(d));

  let status = null;
  if ((row.saldoAFavorGenerado || 0) > 0.005) status = { label: 'SALDO A FAVOR', color: AZUL, border: '#A0D0FF' };
  else if (curDebt && curPaid) status = { label: 'PAGO PARCIAL', color: C.amber, border: '#FFE0A0' };
  else if (curDebt) status = { label: 'SIN ABONAR', color: ROJO, border: '#FFCCCC' };
  let amountTxt; let amountRed = false;
  if (status?.label === 'PAGO PARCIAL') amountTxt = `${fmt(curPaid.subtotal, currency)} / ${fmt(r2(curPaid.subtotal + curDebt.debe), currency)}`;
  else if (status?.label === 'SIN ABONAR') { amountTxt = fmt(curDebt.debe, currency); amountRed = true; } else amountTxt = fmt(curPaid ? r2(curPaid.subtotal + (row.saldoAFavorGenerado || 0)) : row.totalCobrado, currency);

  const items = [];
  if (oldDebts.length) {
    items.push({ k: 'title', text: 'Deudas Acumuladas' });
    for (const d of oldDebts) items.push({ k: 'line', text: `Período ${d.periodLabel}`, amount: d.debe, dark: true });
    items.push({ k: 'total', text: 'Total Deuda', amount: r2(oldDebts.reduce((s, d) => s + d.debe, 0)) });
    items.push({ k: 'title', text: 'Liquidación Actual' });
  }
  if (curPaid) {
    for (const l of curPaid.renglones) items.push({ k: 'line', text: l.tipo === 'ALQUILER' ? alquilerConPeriodo(l.concepto, curPaid) : l.concepto, amount: l.importe });
  }
  if (oldDebts.length && curDebt) items.push({ k: 'sinAbonar', text: 'TOTAL SIN ABONAR (deudas + mes actual)', amount: row.totalAdeudado });
  if (otherPaid.length) {
    items.push({ k: 'blueTitle', text: `Cobrado de deudas anteriores (en ${row.periodo.label})` });
    for (const m of otherPaid) items.push({ k: 'line', text: `Período ${m.periodLabel}`, amount: m.subtotal, dark: true });
    items.push({ k: 'blueTotal', text: 'Total cobrado períodos ant.', amount: r2(otherPaid.reduce((s, m) => s + m.subtotal, 0)) });
  }
  return { status, amountTxt, amountRed, items };
};

const drawBoxPDF = (doc, P, state, row, currency) => {
  const { C, PAGE, W, F } = P;
  const L = PAGE.margin;
  const c = tarjetaNoviembre(row, P, currency);
  const h = 34 + c.items.reduce((s, it) => s + ITEM_H[it.k], 0) + 6;
  if (state.y + h + 8 > PAGE.height - PAGE.margin - 2) { doc.addPage(); state.y = PAGE.margin; }
  const y = state.y;
  P.fillR(doc, L, y, W, h, C.snow, 0);
  P.strokeR(doc, L, y, W, h, c.status?.border || C.line, 0.5, 0);

  const addr = [row.propiedad?.direccion, row.propiedad?.piso ? `Piso ${row.propiedad.piso}` : null, row.propiedad?.depto].filter(Boolean).join(', ');
  doc.font(F.b).fontSize(9).fillColor(C.black).text(addr, L + 12, y + 8, { width: W * 0.55 });
  const dni = row.inquilino?.dni ? P.formatDocumento(row.inquilino.dni) : null;
  doc.font(F.r).fontSize(8).fillColor(C.medium)
    .text(`${row.inquilino?.nombre || ''}${dni?.formatted ? ` - ${dni.label}: ${dni.formatted}` : ''}`, L + 12, y + 20, { width: W * 0.55 });
  if (c.status) doc.font(F.b).fontSize(7).fillColor(c.status.color).text(c.status.label, L + 12, y + 8, { width: W - 24, align: 'right' });
  doc.font(F.b).fontSize(10).fillColor(c.amountRed ? ROJO : C.black).text(c.amountTxt, L + 12, y + 18, { width: W - 24, align: 'right' });

  let iy = y + 34;
  const right = (txt, font, color) => doc.font(font).fontSize(8).fillColor(color).text(txt, L + 24, iy, { width: W - 48, align: 'right' });
  for (const it of c.items) {
    if (it.k === 'title') {
      doc.font(F.b).fontSize(8).fillColor(C.black).text(it.text, L + 12, iy);
    } else if (it.k === 'line') {
      doc.font(F.r).fontSize(8).fillColor(it.dark ? C.dark : C.medium).text(it.text, L + 24, iy, { width: W * 0.55 });
      right(fmt(it.amount, currency), F.r, C.dark);
    } else if (it.k === 'total') {
      doc.font(F.b).fontSize(8).fillColor(C.black).text(it.text, L + 24, iy);
      right(fmt(it.amount, currency), F.b, C.black);
    } else if (it.k === 'sinAbonar') {
      doc.font(F.b).fontSize(8).fillColor(ROJO).text(it.text, L + 12, iy + 3, { width: W * 0.6 });
      doc.text(fmt(it.amount, currency), L + 12, iy + 3, { width: W - 24, align: 'right' });
    } else if (it.k === 'blueTitle') {
      doc.font(F.b).fontSize(8).fillColor(AZUL).text(it.text, L + 12, iy + 4, { width: W - 24 });
    } else if (it.k === 'blueTotal') {
      doc.font(F.b).fontSize(8).fillColor(AZUL).text(it.text, L + 24, iy);
      right(fmt(it.amount, currency), F.b, AZUL);
    }
    iy += ITEM_H[it.k];
  }
  state.y = y + h + 8;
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
    if (hr) {
      const honH = 12 + 13 * ((hr.porcentaje > 0 ? 1 : 0) + hr.gastos.length) + (hr.gastos.length ? 6 : 0) + 26;
      ensure(honH + 14);
      P.fillR(doc, L, state.y, W, honH, C.snow, 0);
      P.strokeR(doc, L, state.y, W, honH, C.line, 0.5, 0);
      let hy = state.y + 8;
      doc.font(F.b).fontSize(9).fillColor(C.medium).text('HONORARIOS', L + 12, hy);
      hy += 10;
      if (hr.porcentaje > 0) {
        doc.font(F.r).fontSize(9).fillColor(C.dark).text(`Honorarios alquiler (${hr.porcentaje}%)`, L + 12, hy);
        doc.font(F.b).fontSize(9).fillColor(C.black); amountAt(fmt(hr.montoAlquiler, currency), hy);
        hy += 13;
      }
      for (const g of hr.gastos) {
        doc.font(F.r).fontSize(8.5).fillColor(C.dark).text(`  ${g.concepto}`, L + 12, hy, { width: W * 0.65 });
        doc.font(F.b).fontSize(8.5).fillColor(C.black); amountAt(fmt(g.importe, currency), hy);
        hy += 13;
      }
      if (hr.gastos.length) {
        doc.strokeColor(C.line).lineWidth(0.4).moveTo(L + 12, hy).lineTo(L + W - 12, hy).stroke();
        hy += 4;
      }
      doc.font(F.b).fontSize(10).fillColor(C.black).text('TOTAL HONORARIOS', L + 12, hy);
      amountAt(fmt(hr.total, currency), hy);
      hy += 12;
      doc.font(F.r).fontSize(7.5).fillColor(C.dark).text(`Son: ${numeroATexto(hr.total)}`, L + 12, hy, { width: W - 24 });
      state.y += honH + 6;
    }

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
  generateLiquidacionAllPDF, generateLiquidacionPDF,
  generateLiquidacionAllDOCX, generateLiquidacionDOCX,
  generateLiquidacionAllHTML, generateLiquidacionHTML,
  generateLiquidacionExcel,
};
