// HTML Templates - Editable HTML for copy/paste into Word

const fmt = (amount, currency = 'ARS') => {
  if (amount == null) return '-';
  const p = currency === 'ARS' ? '$ ' : currency + ' ';
  return p + Number(amount).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

const fmtDate = (d) => {
  if (!d) return '-';
  return new Date(d).toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric' });
};

const escHtml = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ============================================
// LIQUIDACION HTML
// ============================================

const generatePagoEfectivoHTML = (data) => {
  const emp = data.empresa;

  const conceptRows = data.conceptos.map((c, i) => `
    <tr style="background:${i % 2 === 1 ? '#F5F5F5' : '#FFFFFF'}">
      <td style="padding:6px 10px;border-bottom:1px solid #E0E0E0;font-family:Arial;font-size:11pt;color:#000">${escHtml(c.concepto)}</td>
      <td style="padding:6px 10px;border-bottom:1px solid #E0E0E0;font-family:Arial;font-size:11pt;color:#333;text-align:right">${fmt(c.importe, data.currency)}</td>
    </tr>`).join('');

  const fiscalParts = [
    emp.cuit ? `CUIT: ${escHtml(emp.cuit)}` : null,
    emp.ingBrutos ? `ING. BRUTOS: ${escHtml(emp.ingBrutos)}` : null,
    emp.fechaInicioAct ? `Inicio Act.: ${escHtml(emp.fechaInicioAct)}` : null,
  ].filter(Boolean).join(' &nbsp;&nbsp; ');

  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <title>Recibo - ${escHtml(data.inquilino.nombre)} - ${escHtml(data.periodo.label)}</title>
</head>
<body style="margin:20mm;font-family:Arial,sans-serif;color:#000;max-width:600px">

  <!-- HEADER -->
  <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:10px">
    <div>
      <h1 style="font-family:Arial;font-size:14pt;color:#000;margin:0">${escHtml(emp.nombre || 'Inmobiliaria')}</h1>
      <p style="font-family:Arial;font-size:8pt;color:#666;margin:2px 0">${escHtml([emp.direccion, emp.telefono, emp.email].filter(Boolean).join(' | '))}</p>
    </div>
    <div style="text-align:center;border:1px solid #000;padding:6px 14px;border-radius:4px">
      <p style="font-family:Arial;font-size:8pt;color:#666;margin:0">N° ${escHtml(data.receiptNumber)}</p>
      <p style="font-family:Arial;font-size:14pt;font-weight:bold;color:#000;margin:4px 0">RECIBO</p>
      <p style="font-family:Arial;font-size:8pt;color:#666;margin:0">${fmtDate(data.fecha)}</p>
    </div>
  </div>

  ${fiscalParts ? `<p style="font-family:Arial;font-size:7pt;color:#999;margin:0 0 6px 0">${fiscalParts}</p>` : ''}
  ${emp.ivaCondicion ? `
  <div style="border-top:1px solid #000;border-bottom:1px solid #000;padding:4px 0;text-align:center;margin-bottom:10px">
    <strong style="font-family:Arial;font-size:9pt;color:#000">${escHtml(emp.ivaCondicion)}</strong>
  </div>` : ''}

  <!-- CLIENT DATA -->
  <p style="font-family:Arial;font-size:10pt;margin:4px 0"><strong>Señor/es:</strong> ${escHtml(data.inquilino.nombre)}</p>
  <p style="font-family:Arial;font-size:10pt;margin:4px 0"><strong>Domicilio:</strong> ${escHtml(data.propiedad.direccion)}</p>
  <p style="font-family:Arial;font-size:10pt;margin:4px 0"><strong>Período:</strong> ${escHtml(data.periodo.label)}</p>
  ${data.propietario?.nombre ? `<p style="font-family:Arial;font-size:10pt;margin:4px 0 12px 0"><strong>Por cuenta y orden de:</strong> ${escHtml(data.propietario.nombre)}</p>` : '<div style="margin-bottom:12px"></div>'}

  <!-- TABLE -->
  <table style="width:100%;border-collapse:collapse">
    <tr style="background:#333">
      <th style="padding:6px 10px;font-family:Arial;font-size:9pt;color:#FFF;text-align:left">CONCEPTO</th>
      <th style="padding:6px 10px;font-family:Arial;font-size:9pt;color:#FFF;text-align:right">IMPORTE</th>
    </tr>
    ${conceptRows}
    <tr style="background:#000">
      <td style="padding:8px 10px;font-family:Arial;font-size:13pt;color:#FFF;font-weight:bold">TOTAL</td>
      <td style="padding:8px 10px;font-family:Arial;font-size:13pt;color:#FFF;font-weight:bold;text-align:right">${fmt(data.total, data.currency)}</td>
    </tr>
  </table>

  ${data.totalEnLetras ? `<p style="font-family:Arial;font-size:8pt;color:#333;font-style:italic;margin-top:8px">Son: ${escHtml(data.totalEnLetras)}</p>` : ''}

  ${data.pagos && data.pagos.length > 0 ? (() => {
    const totalPagado = data.pagos.reduce((s, p) => s + p.monto, 0);
    const saldo = data.total - totalPagado;
    const saldoRow = Math.abs(saldo) > 0.01
      ? `<p style="font-family:Arial;font-size:9pt;font-weight:bold;margin:4px 0 0 0">${saldo > 0 ? 'Saldo a Pagar' : 'Saldo a Favor'}: ${fmt(Math.abs(saldo), data.currency)}</p>`
      : '';
    return `
  <div style="margin-top:12px;border-top:1px solid #E0E0E0;padding-top:8px">
    <p style="font-family:Arial;font-size:8pt;font-weight:bold;margin:0 0 4px 0">Pagos realizados:</p>
    ${data.pagos.map(p => {
      const fechaStr = p.fecha ? new Date(p.fecha).toLocaleDateString('es-AR', { timeZone: 'UTC' }) : '-';
      return `<p style="font-family:Arial;font-size:8pt;margin:2px 0 2px 10px">- ${fechaStr} — ${fmt(p.monto, data.currency)} — ${escHtml(p.metodo)}</p>`;
    }).join('')}
    <p style="font-family:Arial;font-size:9pt;font-weight:bold;margin:6px 0 2px 0">Total Pagado: ${fmt(totalPagado, data.currency)}</p>
    ${saldoRow}
  </div>`;
  })() : ''}

  <!-- FOOTER -->
  <div style="margin-top:20px;border-top:1px solid #E0E0E0;padding-top:8px">
    <p style="font-family:Arial;font-size:7pt;color:#999">Generado por ${escHtml(emp.nombre || 'Inmobiliaria')}${emp.cuit ? ` | CUIT ${escHtml(emp.cuit)}` : ''}</p>
  </div>

</body>
</html>`;
};

// ============================================
// PAGO EFECTIVO ALL HTML (Multiple Recibos)
// ============================================

const generatePagoEfectivoAllHTML = (dataArray) => {
  if (dataArray.length === 0) return '<html><body><p>Sin datos</p></body></html>';

  const blocks = dataArray.map((data) => generatePagoEfectivoHTML(data)
    .replace(/<!DOCTYPE html>[\s\S]*?<body[^>]*>/, '')
    .replace(/<\/body>[\s\S]*<\/html>/, '')
  );

  const emp = dataArray[0].empresa;

  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <title>Recibos de Pago - Consolidado</title>
  <style>
    @media print { .recibo-block { page-break-after: always; } .recibo-block:last-child { page-break-after: auto; } }
  </style>
</head>
<body style="margin:20mm;font-family:Arial,sans-serif;color:#000;max-width:600px">
  ${blocks.map(b => `<div class="recibo-block">${b}<hr style="border:none;border-top:2px solid #000;margin:30px 0"></div>`).join('\n')}
</body>
</html>`;
};

module.exports = {
  generatePagoEfectivoHTML,
  generatePagoEfectivoAllHTML,
};
