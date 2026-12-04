'use strict';

/**
 * Salidas de la Liquidación por fecha de pago: PDF, Word, HTML y Excel.
 *
 * Todas dibujan las MISMAS líneas (`liquidacionDisplayLines`) y los mismos totales
 * (`computeGrandTotalsPorFecha`): no hay cálculo propio en ningún formato. Antes cada
 * formato leía campos distintos (p. ej. "TOTAL ALQUILERES COBRADOS" salía de un campo en la
 * pantalla y el PDF y de otro, con punitorios, en el Word/HTML/Excel).
 */

const PDFDocument = require('pdfkit');
const ExcelJS = require('exceljs');
const {
  Document, Packer, Paragraph, TextRun, TabStopType, BorderStyle,
} = require('docx');
const { liquidacionDisplayLines, computeGrandTotalsPorFecha } = require('./liquidacionPorFecha');
const { numeroATexto } = require('../utils/helpers');

const fmt = (amount, currency = 'ARS') => {
  if (amount == null) return '-';
  const p = currency === 'ARS' ? '$ ' : `${currency} `;
  return p + Number(amount).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
const fmtDate = (d) => (d ? new Date(d).toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' }) : '-');
const escHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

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
    if (r.sinCobros) continue;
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

/** Lista plana de todos los pagos del mes (para la tabla "Pagos registrados"). */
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

    let y = P.drawHeader(doc, emp);
    y = P.drawTitle(doc, y, 'Liquidación', `Pagos con fecha en ${periodo.label} · ${rows.length} contrato(s)`);
    y = P.drawMetrics(doc, y, [
      { label: 'Total cobrado', value: fmt(t.grandTotal, currency) },
      { label: 'Alquileres cobrados', value: fmt(t.grandAlquilerCobrado, currency) },
      { label: 'Total adeudado', value: fmt(t.grandAdeudado, currency) },
    ]);
    const bottom = PAGE.height - PAGE.margin - 20;
    const ensure = (h) => { if (y + h > bottom) { doc.addPage(); y = PAGE.margin; } };
    const L = PAGE.margin;
    const amountCol = (txt, yy, opts = {}) => doc.text(txt, L, yy, { width: W, align: 'right', ...opts });

    for (const row of rows) {
      const lines = liquidacionDisplayLines(row);
      ensure(60);
      for (const ln of lines) {
        switch (ln.kind) {
          case 'contrato':
            ensure(40);
            doc.strokeColor(C.line).lineWidth(0.5).moveTo(L, y).lineTo(L + W, y).stroke(); y += 6;
            doc.font(F.b).fontSize(10).fillColor(C.black).text(ln.text, L, y, { width: W - 120 });
            amountCol(fmt(ln.importe, currency), y);
            y += 13;
            doc.font(F.r).fontSize(8.5).fillColor(C.medium).text(ln.sub, L, y, { width: W - 120 }); y += 14;
            break;
          case 'seccion':
            ensure(64); // la sección ("Pagos de…", "Deudas") no queda sola al pie de la página
            doc.font(F.b).fontSize(8).fillColor(C.dark).text(ln.text.toUpperCase(), L + 6, y, { characterSpacing: 0.5 }); y += 12;
            break;
          case 'pago':
            ensure(12);
            doc.font(F.r).fontSize(8.5).fillColor(C.dark).text(`${fmtDate(ln.fecha)}   ${ln.text}`, L + 14, y);
            amountCol(fmt(ln.importe, currency), y); y += 11;
            break;
          case 'mes':
            ensure(48); // que el título del mes no quede solo al pie de la página
            y += 2; doc.font(F.b).fontSize(9).fillColor(C.black).text(`${ln.text}:`, L + 14, y); y += 12;
            break;
          case 'renglon':
            ensure(12);
            doc.font(F.r).fontSize(8.5).fillColor(ln.tipo === 'SALDO_A_FAVOR' ? C.brand : C.dark).text(ln.text, L + 26, y, { width: W - 150 });
            amountCol(fmt(ln.importe, currency), y); y += 11;
            break;
          case 'debe':
            ensure(12);
            doc.font(F.b).fontSize(8.5).fillColor(C.red).text(ln.text, L + 26, y);
            amountCol(fmt(ln.importe, currency), y); y += 12;
            break;
          case 'total':
            ensure(18);
            y += 2; doc.strokeColor(C.light).lineWidth(0.3).moveTo(L + 14, y).lineTo(L + W, y).stroke(); y += 4;
            doc.font(F.b).fontSize(9.5).fillColor(ln.deuda ? C.red : C.black).text(ln.text, L + 14, y);
            amountCol(fmt(ln.importe, currency), y); y += 14;
            break;
          case 'nota':
            ensure(12);
            doc.font(F.i).fontSize(8).fillColor(C.brand).text(`${ln.text} ${fmt(ln.importe, currency)}`, L + 14, y - 2); y += 10;
            break;
          case 'sinCobros':
            ensure(14);
            doc.font(F.i).fontSize(8.5).fillColor(C.medium).text(ln.text, L + 14, y); y += 13;
            break;
          default: break;
        }
      }
      if (row.honorarios) {
        const h = row.honorarios;
        ensure(16 + 11 * (h.gastosAMiCargo.length + 2));
        doc.font(F.b).fontSize(8).fillColor(C.dark).text('HONORARIOS', L + 6, y); y += 11;
        if (h.porcentaje > 0) {
          doc.font(F.r).fontSize(8.5).text(`Honorarios ${h.porcentaje}% sobre ${fmt(h.baseHonorarios, currency)}`, L + 14, y);
          amountCol(fmt(h.montoAlquiler, currency), y); y += 11;
        }
        for (const g of h.gastosAMiCargo) { doc.font(F.r).fontSize(8.5).text(g.concepto, L + 14, y); amountCol(fmt(g.importe, currency), y); y += 11; }
        doc.font(F.b).fontSize(8.5).text('Total honorarios', L + 14, y); amountCol(fmt(h.monto, currency), y); y += 14;
      }
      y += 6;
    }

    // Totales generales.
    ensure(140);
    y = P.drawSection(doc, y + 4, 'Totales del mes');
    const bigRow = (label, value) => {
      ensure(40);
      P.fillR(doc, L, y, W, 22, C.black, 2);
      doc.font(F.b).fontSize(11).fillColor(C.white).text(label, L + 10, y + 6);
      doc.text(fmt(value, currency), L, y + 6, { width: W - 10, align: 'right' });
      y += 26;
      doc.font(F.i).fontSize(8).fillColor(C.dark).text(`Son: ${numeroATexto(value)}`, L + 4, y); y += 14;
    };
    bigRow('TOTAL COBRADO EN EL MES', t.grandTotal);
    bigRow('TOTAL ALQUILERES COBRADOS', t.grandAlquilerCobrado);
    for (const [k, v] of totalsLines(t)) {
      doc.font(F.r).fontSize(8.5).fillColor(C.dark).text(k, L + 4, y); amountCol(fmt(v, currency), y); y += 11;
    }
    if (t.grandAdeudado > 0) {
      doc.font(F.b).fontSize(9).fillColor(C.red).text(`Total adeudado (${t.conDeuda} contrato/s)`, L + 4, y + 2);
      amountCol(fmt(t.grandAdeudado, currency), y + 2); y += 16;
    }

    const hr = honorariosResumen(rows);
    if (hr) {
      ensure(30 + 11 * hr.gastos.length);
      y = P.drawSection(doc, y + 6, 'Honorarios totales');
      if (hr.porcentaje > 0) { doc.font(F.r).fontSize(8.5).fillColor(C.dark).text(`Honorarios alquiler (${hr.porcentaje}%)`, L + 4, y); amountCol(fmt(hr.montoAlquiler, currency), y); y += 11; }
      for (const g of hr.gastos) { doc.text(g.concepto, L + 4, y); amountCol(fmt(g.importe, currency), y); y += 11; }
      doc.font(F.b).text('TOTAL HONORARIOS', L + 4, y); amountCol(fmt(hr.total, currency), y); y += 16;
      const b = emp.banco || {};
      if (b.cbu || b.alias) {
        const datos = [['Banco', b.nombre], ['Titular', b.titular], ['CUIT', b.cuit], ['Tipo', b.tipoCuenta], ['N° cuenta', b.numeroCuenta], ['CBU', b.cbu], ['Alias', b.alias]].filter(([, v]) => v);
        ensure(14 + 11 * datos.length);
        doc.font(F.b).fontSize(8).text('Datos para transferencia de honorarios', L + 4, y); y += 11;
        for (const [k, v] of datos) { doc.font(F.r).fontSize(8.5).text(`${k}: ${v}`, L + 4, y); y += 11; }
      }
    }

    const pagos = todosLosPagos(rows);
    if (pagos.length) {
      ensure(40);
      y = P.drawSection(doc, y + 6, 'Pagos registrados');
      for (const p of pagos) {
        ensure(12);
        doc.font(F.r).fontSize(8).fillColor(C.dark).text(`${fmtDate(p.fecha)}   ${p.inquilino || ''}`, L + 4, y, { width: W - 200 });
        doc.text(p.metodo === 'TRANSFERENCIA' ? 'Transf.' : 'Efectivo', L + W - 190, y);
        amountCol(fmt(p.monto, currency), y); y += 11;
      }
      doc.font(F.b).fontSize(8.5).text('Total pagado', L + 4, y + 2); amountCol(fmt(t.grandTotal, currency), y + 2);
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
  const para = (runs, opts = {}) => new Paragraph({
    children: runs, tabStops: [{ type: TabStopType.RIGHT, position: RIGHT }], spacing: { after: 30 }, ...opts,
  });
  const run = (text, o = {}) => new TextRun({ text, font: 'Arial', size: 18, ...o });
  const ch = [];
  ch.push(para([run((emp.nombre || 'Inmobiliaria').toUpperCase(), { bold: true, size: 28 })]));
  const contact = [emp.email, emp.telefono, emp.direccion].filter(Boolean).join(' | ');
  if (contact) ch.push(para([run(contact, { size: 16, color: '666666' })]));
  ch.push(para([run('LIQUIDACIÓN', { bold: true, size: 26 }), run(`   Pagos con fecha en ${periodo.label}`, { size: 20, color: '666666' })],
    { border: { top: { style: BorderStyle.SINGLE, size: 6, color: '000000' } }, spacing: { before: 120, after: 160 } }));

  for (const row of rows) {
    for (const ln of liquidacionDisplayLines(row)) {
      switch (ln.kind) {
        case 'contrato':
          ch.push(para([run(ln.text, { bold: true, size: 20 }), run(` — ${ln.sub}`, { size: 18, color: '666666' }), run(`\t${fmt(ln.importe, currency)}`, { bold: true, size: 20 })],
            { border: { top: { style: BorderStyle.SINGLE, size: 2, color: 'E0E0E0' } }, spacing: { before: 200, after: 60 } }));
          break;
        case 'seccion': ch.push(para([run(ln.text.toUpperCase(), { bold: true, size: 16, color: '333333' })], { spacing: { before: 80, after: 30 } })); break;
        case 'pago': ch.push(para([run(`    ${fmtDate(ln.fecha)}   ${ln.text}`, { size: 16 }), run(`\t${fmt(ln.importe, currency)}`, { size: 16 })])); break;
        case 'mes': ch.push(para([run(`  ${ln.text}:`, { bold: true, size: 18 })], { spacing: { before: 60, after: 20 } })); break;
        case 'renglon': ch.push(para([run(`      ${ln.text}`, { size: 16, color: ln.tipo === 'SALDO_A_FAVOR' ? '0066CC' : '333333' }), run(`\t${fmt(ln.importe, currency)}`, { size: 16 })])); break;
        case 'debe': ch.push(para([run('      Debe', { bold: true, size: 16, color: 'CC0000' }), run(`\t${fmt(ln.importe, currency)}`, { bold: true, size: 16, color: 'CC0000' })])); break;
        case 'total': ch.push(para([run(`  ${ln.text}`, { bold: true, size: 18, color: ln.deuda ? 'CC0000' : '000000' }), run(`\t${fmt(ln.importe, currency)}`, { bold: true, size: 18, color: ln.deuda ? 'CC0000' : '000000' })], { spacing: { before: 40, after: 30 } })); break;
        case 'nota': ch.push(para([run(`  ${ln.text} ${fmt(ln.importe, currency)}`, { italics: true, size: 15, color: '0066CC' })])); break;
        case 'sinCobros': ch.push(para([run(`  ${ln.text}`, { italics: true, size: 16, color: '666666' })])); break;
        default: break;
      }
    }
    if (row.honorarios) {
      const h = row.honorarios;
      ch.push(para([run('  HONORARIOS', { bold: true, size: 16 })], { spacing: { before: 60 } }));
      if (h.porcentaje > 0) ch.push(para([run(`    Honorarios ${h.porcentaje}% sobre ${fmt(h.baseHonorarios, currency)}`, { size: 16 }), run(`\t${fmt(h.montoAlquiler, currency)}`, { size: 16 })]));
      for (const g of h.gastosAMiCargo) ch.push(para([run(`    ${g.concepto}`, { size: 16 }), run(`\t${fmt(g.importe, currency)}`, { size: 16 })]));
      ch.push(para([run('    Total honorarios', { bold: true, size: 16 }), run(`\t${fmt(h.monto, currency)}`, { bold: true, size: 16 })]));
    }
  }

  const big = (label, v) => {
    ch.push(para([run(label, { bold: true, size: 22, color: 'FFFFFF' }), run(`\t${fmt(v, currency)}`, { bold: true, size: 22, color: 'FFFFFF' })],
      { shading: { fill: '000000' }, spacing: { before: 200, after: 40 } }));
    ch.push(para([run(`Son: ${numeroATexto(v)}`, { italics: true, size: 16 })]));
  };
  big('TOTAL COBRADO EN EL MES', t.grandTotal);
  big('TOTAL ALQUILERES COBRADOS', t.grandAlquilerCobrado);
  for (const [k, v] of totalsLines(t)) ch.push(para([run(k, { size: 16 }), run(`\t${fmt(v, currency)}`, { size: 16 })]));
  if (t.grandAdeudado > 0) ch.push(para([run(`Total adeudado (${t.conDeuda} contrato/s)`, { bold: true, size: 18, color: 'CC0000' }), run(`\t${fmt(t.grandAdeudado, currency)}`, { bold: true, size: 18, color: 'CC0000' })]));
  const hr = honorariosResumen(rows);
  if (hr) {
    ch.push(para([run('HONORARIOS TOTALES', { bold: true, size: 18 })], { spacing: { before: 160 } }));
    if (hr.porcentaje > 0) ch.push(para([run(`Honorarios alquiler (${hr.porcentaje}%)`, { size: 16 }), run(`\t${fmt(hr.montoAlquiler, currency)}`, { size: 16 })]));
    for (const g of hr.gastos) ch.push(para([run(g.concepto, { size: 16 }), run(`\t${fmt(g.importe, currency)}`, { size: 16 })]));
    ch.push(para([run('TOTAL HONORARIOS', { bold: true, size: 18 }), run(`\t${fmt(hr.total, currency)}`, { bold: true, size: 18 })]));
  }
  const pagos = todosLosPagos(rows);
  if (pagos.length) {
    ch.push(para([run('PAGOS REGISTRADOS', { bold: true, size: 18 })], { spacing: { before: 160 } }));
    for (const p of pagos) ch.push(para([run(`${fmtDate(p.fecha)}   ${p.inquilino || ''}   ${p.metodo === 'TRANSFERENCIA' ? 'Transf.' : 'Efectivo'}`, { size: 16 }), run(`\t${fmt(p.monto, currency)}`, { size: 16 })]));
    ch.push(para([run('Total pagado', { bold: true, size: 16 }), run(`\t${fmt(t.grandTotal, currency)}`, { bold: true, size: 16 })]));
  }
  const doc = new Document({ sections: [{ properties: { page: { margin: { top: 900, bottom: 900, left: 1000, right: 1000 } } }, children: ch }] });
  return Packer.toBuffer(doc);
};
const generateLiquidacionDOCX = (row) => generateLiquidacionAllDOCX([row]);

// ============================================================================
// HTML
// ============================================================================

const generateLiquidacionAllHTML = (rows) => {
  const { emp, currency, periodo } = headerInfo(rows);
  const t = computeGrandTotalsPorFecha(rows);
  const row2 = (label, value, style = '') => `<tr><td style="padding:2px 8px;${style}">${label}</td><td style="padding:2px 8px;text-align:right;white-space:nowrap;${style}">${value}</td></tr>`;
  const blocks = rows.map((row) => {
    const trs = liquidacionDisplayLines(row).map((ln) => {
      switch (ln.kind) {
        case 'contrato': return `<tr><td style="padding:6px 8px 0;font-size:10.5pt"><strong>${escHtml(ln.text)}</strong><br><span style="color:#666;font-size:9pt">${escHtml(ln.sub)}</span></td><td style="padding:6px 8px 0;text-align:right;font-weight:bold;white-space:nowrap">${fmt(ln.importe, currency)}</td></tr>`;
        case 'seccion': return `<tr><td colspan="2" style="padding:8px 8px 2px;font-size:8pt;font-weight:bold;letter-spacing:.5px;color:#333">${escHtml(ln.text.toUpperCase())}</td></tr>`;
        case 'pago': return row2(`<span style="padding-left:12px">${fmtDate(ln.fecha)} &nbsp; ${escHtml(ln.text)}</span>`, fmt(ln.importe, currency), 'font-size:9pt;color:#333');
        case 'mes': return `<tr><td colspan="2" style="padding:4px 8px 0 20px;font-weight:bold;font-size:9pt">${escHtml(ln.text)}:</td></tr>`;
        case 'renglon': return row2(`<span style="padding-left:32px">${escHtml(ln.text)}</span>`, fmt(ln.importe, currency), `font-size:9pt;color:${ln.tipo === 'SALDO_A_FAVOR' ? '#0066CC' : '#333'}`);
        case 'debe': return row2('<span style="padding-left:32px">Debe</span>', fmt(ln.importe, currency), 'font-size:9pt;font-weight:bold;color:#CC0000');
        case 'total': return row2(`<span style="padding-left:12px">${escHtml(ln.text)}</span>`, fmt(ln.importe, currency), `font-weight:bold;border-top:1px solid #ddd;color:${ln.deuda ? '#CC0000' : '#000'}`);
        case 'nota': return `<tr><td colspan="2" style="padding:0 8px 4px 20px;font-size:8pt;font-style:italic;color:#0066CC">${escHtml(ln.text)} ${fmt(ln.importe, currency)}</td></tr>`;
        case 'sinCobros': return `<tr><td colspan="2" style="padding:2px 8px 2px 20px;font-style:italic;color:#666;font-size:9pt">${escHtml(ln.text)}</td></tr>`;
        default: return '';
      }
    }).join('');
    let hon = '';
    if (row.honorarios) {
      const h = row.honorarios;
      hon = `<tr><td colspan="2" style="padding:6px 8px 2px;font-size:8pt;font-weight:bold">HONORARIOS</td></tr>`
        + (h.porcentaje > 0 ? row2(`<span style="padding-left:12px">Honorarios ${h.porcentaje}% sobre ${fmt(h.baseHonorarios, currency)}</span>`, fmt(h.montoAlquiler, currency), 'font-size:9pt') : '')
        + h.gastosAMiCargo.map((g) => row2(`<span style="padding-left:12px">${escHtml(g.concepto)}</span>`, fmt(g.importe, currency), 'font-size:9pt')).join('')
        + row2('<span style="padding-left:12px">Total honorarios</span>', fmt(h.monto, currency), 'font-size:9pt;font-weight:bold');
    }
    return `<table style="width:100%;border-collapse:collapse;margin-bottom:10px;border:1px solid #E0E0E0;background:#FAFAFA;page-break-inside:avoid">${trs}${hon}</table>`;
  }).join('');
  const hr = honorariosResumen(rows);
  const big = (label, v) => `<div style="background:#000;color:#fff;padding:8px 10px;margin-top:12px;display:flex;justify-content:space-between"><strong>${label}</strong><strong>${fmt(v, currency)}</strong></div><p style="font-size:8pt;font-style:italic;margin:4px 0">Son: ${escHtml(numeroATexto(v))}</p>`;
  const pagos = todosLosPagos(rows);
  return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><title>Liquidación - ${escHtml(periodo.label)}</title></head>
<body style="margin:20mm;font-family:Arial,sans-serif;color:#000;max-width:720px">
<div style="border-bottom:2px solid #000;padding-bottom:8px;margin-bottom:16px"><h1 style="font-size:14pt;margin:0">${escHtml(emp.nombre || 'Inmobiliaria')}</h1>
<p style="font-size:8pt;color:#666;margin:4px 0">${escHtml([emp.email, emp.telefono, emp.direccion].filter(Boolean).join(' | '))}</p></div>
<h2 style="font-size:13pt;letter-spacing:1.5px;margin:0 0 4px">LIQUIDACIÓN</h2>
<p style="font-size:9pt;color:#666;margin:0 0 14px">Pagos con fecha en ${escHtml(periodo.label)} · ${rows.length} contrato(s)</p>
${blocks}
${big('TOTAL COBRADO EN EL MES', t.grandTotal)}
${big('TOTAL ALQUILERES COBRADOS', t.grandAlquilerCobrado)}
<table style="width:100%;font-size:9pt">${totalsLines(t).map(([k, v]) => row2(k, fmt(v, currency))).join('')}
${t.grandAdeudado > 0 ? row2(`Total adeudado (${t.conDeuda} contrato/s)`, fmt(t.grandAdeudado, currency), 'font-weight:bold;color:#CC0000') : ''}</table>
${hr ? `<h3 style="font-size:10pt;margin-top:14px">HONORARIOS TOTALES</h3><table style="width:100%;font-size:9pt">${hr.porcentaje > 0 ? row2(`Honorarios alquiler (${hr.porcentaje}%)`, fmt(hr.montoAlquiler, currency)) : ''}${hr.gastos.map((g) => row2(escHtml(g.concepto), fmt(g.importe, currency))).join('')}${row2('TOTAL HONORARIOS', fmt(hr.total, currency), 'font-weight:bold')}</table>` : ''}
${pagos.length ? `<h3 style="font-size:10pt;margin-top:14px">PAGOS REGISTRADOS</h3><table style="width:100%;font-size:8.5pt">${pagos.map((p) => row2(`${fmtDate(p.fecha)} &nbsp; ${escHtml(p.inquilino || '')} &nbsp; ${p.metodo === 'TRANSFERENCIA' ? 'Transf.' : 'Efectivo'}`, fmt(p.monto, currency))).join('')}${row2('Total pagado', fmt(t.grandTotal, currency), 'font-weight:bold')}</table>` : ''}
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
      const concepto = ln.kind === 'pago' ? `Pago ${fmtDate(ln.fecha)} (${ln.text})` : ln.text;
      det.addRow([r.propiedad?.direccion, r.inquilino?.nombre, seccion, mes, concepto, ln.importe ?? null]);
    }
  }
  det.columns = [{ width: 32 }, { width: 28 }, { width: 20 }, { width: 16 }, { width: 46 }, { width: 16 }];
  det.getColumn(6).numFmt = MONEY;

  const pg = wb.addWorksheet('Pagos');
  head(pg, ['Fecha', 'Inquilino', 'Propiedad', 'Medio', 'Monto']);
  for (const p of todosLosPagos(rows)) pg.addRow([fmtDate(p.fecha), p.inquilino, p.propiedad, p.metodo === 'TRANSFERENCIA' ? 'Transferencia' : 'Efectivo', p.monto]);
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
