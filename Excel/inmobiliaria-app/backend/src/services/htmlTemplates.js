// HTML Templates - Editable HTML for copy/paste into Word
const { MONTH_NAMES, computeGrandTotals } = require('./reportDataService');
const { numeroATexto } = require('../utils/helpers');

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

const generateLiquidacionHTML = (data) => {
  const emp = data.empresa;
  const addr = [data.propiedad.direccion, data.propiedad.piso ? `Piso ${data.propiedad.piso}` : null, data.propiedad.depto].filter(Boolean).join(', ');

  const conceptRows = data.conceptos.map((c, i) => {
    const boldStyle = c.isAjuste ? 'font-weight:bold;' : '';
    return `
    <tr style="background:${i % 2 === 1 ? '#F5F5F5' : '#FFFFFF'}">
      <td style="padding:6px 10px;border-bottom:1px solid #E0E0E0;font-family:Arial;font-size:11pt;color:#000;${boldStyle}">${escHtml(c.concepto)}</td>
      <td style="padding:6px 10px;border-bottom:1px solid #E0E0E0;font-family:Arial;font-size:11pt;color:#333;text-align:right;${boldStyle}">${fmt(c.importe, data.currency)}</td>
    </tr>`;
  }).join('');

  let paymentsSection = '';
  if (data.transacciones && data.transacciones.length > 0) {
    const payRows = data.transacciones.map((t, i) => {
      const metodo = t.metodo === 'TRANSFERENCIA' ? 'Transferencia' : 'Efectivo';
      return `
      <tr style="background:${i % 2 === 1 ? '#F5F5F5' : '#FFF'}">
        <td style="padding:5px 10px;border-bottom:1px solid #E0E0E0;font-family:Arial;font-size:10pt">${fmtDate(t.fecha)}</td>
        <td style="padding:5px 10px;border-bottom:1px solid #E0E0E0;font-family:Arial;font-size:10pt">${metodo}</td>
        <td style="padding:5px 10px;border-bottom:1px solid #E0E0E0;font-family:Arial;font-size:10pt;text-align:right">${fmt(t.monto, data.currency)}</td>
      </tr>`;
    }).join('');

    let balanceRow = '';
    if (data.balance !== 0) {
      const balLabel = data.balance > 0 ? 'Saldo a Favor' : 'Saldo Pendiente';
      balanceRow = `<p style="font-family:Arial;font-size:11pt;color:#333"><strong>${balLabel}:</strong> ${fmt(Math.abs(data.balance), data.currency)}</p>`;
    }

    paymentsSection = `
    <div style="margin-top:20px">
      <hr style="border:none;border-top:1px solid #000;margin-bottom:10px">
      <h3 style="font-family:Arial;font-size:12pt;color:#000;letter-spacing:1px;margin:0 0 10px 0">PAGOS REGISTRADOS</h3>
      <table style="width:100%;border-collapse:collapse">
        <tr style="background:#333">
          <th style="padding:6px 10px;font-family:Arial;font-size:9pt;color:#FFF;text-align:left">FECHA</th>
          <th style="padding:6px 10px;font-family:Arial;font-size:9pt;color:#FFF;text-align:left">MÉTODO</th>
          <th style="padding:6px 10px;font-family:Arial;font-size:9pt;color:#FFF;text-align:right">MONTO</th>
        </tr>
        ${payRows}
      </table>
      <p style="font-family:Arial;font-size:11pt;color:#000;margin-top:8px"><strong>Total Pagado:</strong> ${fmt(data.amountPaid, data.currency)}</p>
      ${balanceRow}
    </div>`;
  }

  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <title>Liquidación - ${escHtml(data.inquilino.nombre)} - ${escHtml(data.periodo.label)}</title>
</head>
<body style="margin:20mm;font-family:Arial,sans-serif;color:#000;max-width:700px">

  <!-- HEADER -->
  <div style="border-bottom:2px solid #000;padding-bottom:10px;margin-bottom:20px">
    <h1 style="font-family:Arial;font-size:14pt;color:#000;margin:0">${escHtml(emp.nombre || 'Inmobiliaria')}</h1>
    <p style="font-family:Arial;font-size:8pt;color:#666;margin:4px 0 0 0">${escHtml([emp.email, emp.telefono, emp.direccion, emp.ciudad].filter(Boolean).join(' | '))}</p>
    ${emp.cuit ? `<p style="font-family:Arial;font-size:8pt;color:#666;margin:2px 0 0 0">CUIT: ${escHtml(emp.cuit)}</p>` : ''}
  </div>

  <!-- TITLE -->
  <h2 style="font-family:Arial;font-size:13pt;color:#000;letter-spacing:1.5px;margin:0 0 4px 0">LIQUIDACIÓN</h2>
  <p style="font-family:Arial;font-size:9pt;color:#666;margin:0 0 15px 0">${escHtml(data.periodo.label)}</p>
  <hr style="border:none;border-top:1px solid #000;margin-bottom:15px">

  <!-- INFO -->
  <p style="font-family:Arial;font-size:9pt;color:#666;margin:4px 0"><strong style="color:#000">Inquilino:</strong> ${escHtml(data.inquilino.nombre)}</p>
  <p style="font-family:Arial;font-size:9pt;color:#666;margin:4px 0"><strong style="color:#000">Propiedad:</strong> ${escHtml(addr)}</p>
  <p style="font-family:Arial;font-size:9pt;color:#666;margin:4px 0 15px 0"><strong style="color:#000">Propietario:</strong> ${escHtml(data.propietario.nombre)}</p>

  <!-- TABLE -->
  <table style="width:100%;border-collapse:collapse">
    <tr style="background:#333">
      <th style="padding:6px 10px;font-family:Arial;font-size:9pt;color:#FFF;text-align:left;letter-spacing:0.5px">CONCEPTO</th>
      <th style="padding:6px 10px;font-family:Arial;font-size:9pt;color:#FFF;text-align:right;letter-spacing:0.5px">IMPORTE</th>
    </tr>
    ${conceptRows}
    <tr style="background:#000">
      <td style="padding:8px 10px;font-family:Arial;font-size:13pt;color:#FFF;font-weight:bold">TOTAL ALQUILERES</td>
      <td style="padding:8px 10px;font-family:Arial;font-size:13pt;color:#FFF;font-weight:bold;text-align:right">${fmt(data.subtotalAlquileres, data.currency)}</td>
    </tr>
  </table>

  ${data.subtotalAlquileresEnLetras ? `<p style="font-family:Arial;font-size:8pt;color:#333;font-style:italic;margin-top:8px">Son: ${escHtml(data.subtotalAlquileresEnLetras)}</p>` : ''}

  <table style="width:100%;border-collapse:collapse;margin-top:15px">
    <tr style="background:#000">
      <td style="padding:8px 10px;font-family:Arial;font-size:13pt;color:#FFF;font-weight:bold">TOTAL A PAGAR</td>
      <td style="padding:8px 10px;font-family:Arial;font-size:13pt;color:#FFF;font-weight:bold;text-align:right">${fmt(data.total, data.currency)}</td>
    </tr>
  </table>

  ${data.totalEnLetras ? `<p style="font-family:Arial;font-size:8pt;color:#333;font-style:italic;margin-top:8px">Son: ${escHtml(data.totalEnLetras)}</p>` : ''}

  ${data.honorarios ? (() => {
    const hon = data.honorarios;
    const gastos = hon.gastosAMiCargo || [];
    const alquilerRow = hon.porcentaje > 0
      ? `<tr><td style="padding:4px 10px;font-family:Arial;font-size:10pt;color:#333">Honorarios alquiler (${hon.porcentaje}%)</td><td style="padding:4px 10px;font-family:Arial;font-size:10pt;color:#333;text-align:right">${fmt(hon.montoAlquiler, data.currency)}</td></tr>` : '';
    const gastosRows = gastos.map(g =>
      `<tr><td style="padding:4px 10px 4px 20px;font-family:Arial;font-size:10pt;color:#555">${escHtml(g.concepto)}</td><td style="padding:4px 10px;font-family:Arial;font-size:10pt;color:#333;text-align:right">${fmt(g.importe, data.currency)}</td></tr>`
    ).join('');
    const sep = gastos.length > 0 ? `<tr><td colspan="2" style="border-top:1px solid #E0E0E0;padding:0"></td></tr>` : '';
    return `
  <div style="margin-top:12px;padding:10px;background:#FAFAFA;border:1px solid #E0E0E0">
    <p style="font-family:Arial;font-size:9pt;color:#666;font-weight:bold;margin:0 0 6px 0;letter-spacing:0.5px">HONORARIOS</p>
    <table style="width:100%;border-collapse:collapse">${alquilerRow}${gastosRows}${sep}
      <tr><td style="padding:6px 10px;font-family:Arial;font-size:11pt;font-weight:bold;color:#000">TOTAL HONORARIOS</td><td style="padding:6px 10px;font-family:Arial;font-size:11pt;font-weight:bold;color:#000;text-align:right">${fmt(hon.monto, data.currency)}</td></tr>
    </table>
    ${hon.montoEnLetras ? `<p style="font-family:Arial;font-size:8pt;color:#333;font-style:italic;margin:4px 0 0 0">Son: ${escHtml(hon.montoEnLetras)}</p>` : ''}
  </div>`;
  })() : ''}

  ${emp.banco && (emp.banco.cbu || emp.banco.alias) ? `
  <div style="margin-top:16px;padding:10px;background:#FAFAFA;border:1px solid #E0E0E0">
    <p style="font-family:Arial;font-size:10pt;font-weight:bold;margin:0 0 8px 0">Datos para Transferencia de Honorarios</p>
    ${emp.banco.nombre ? `<p style="font-family:Arial;font-size:9pt;margin:2px 0"><span style="color:#666">Banco:</span> ${escHtml(emp.banco.nombre)}</p>` : ''}
    ${emp.banco.titular ? `<p style="font-family:Arial;font-size:9pt;margin:2px 0"><span style="color:#666">Titular:</span> ${escHtml(emp.banco.titular)}</p>` : ''}
    ${emp.banco.cuit ? `<p style="font-family:Arial;font-size:9pt;margin:2px 0"><span style="color:#666">CUIT:</span> ${escHtml(emp.banco.cuit)}</p>` : ''}
    ${emp.banco.tipoCuenta ? `<p style="font-family:Arial;font-size:9pt;margin:2px 0"><span style="color:#666">Tipo:</span> ${escHtml(emp.banco.tipoCuenta)}</p>` : ''}
    ${emp.banco.cbu ? `<p style="font-family:Arial;font-size:9pt;margin:2px 0"><span style="color:#666">CBU:</span> ${escHtml(emp.banco.cbu)}</p>` : ''}
    ${emp.banco.alias ? `<p style="font-family:Arial;font-size:9pt;margin:2px 0"><span style="color:#666">Alias:</span> ${escHtml(emp.banco.alias)}</p>` : ''}
  </div>` : ''}

  ${paymentsSection}

  <!-- FOOTER -->
  <div style="margin-top:30px;border-top:1px solid #E0E0E0;padding-top:8px">
    <p style="font-family:Arial;font-size:7pt;color:#999">Generado por ${escHtml(emp.nombre || 'Inmobiliaria')}${emp.cuit ? ` | CUIT ${escHtml(emp.cuit)}` : ''}</p>
  </div>

</body>
</html>`;
};

// ============================================
// LIQUIDACION ALL HTML
// ============================================

const generateLiquidacionAllHTML = (dataArray) => {
  if (dataArray.length === 0) return '<html><body><p>Sin datos</p></body></html>';

  // Filas que solo cobraron deudas anteriores (sin liquidación propia del mes) no traen
  // `empresa`/`currency` (ver getLiquidacionesAllContracts); el orden por dirección puede
  // dejar una primera. Tomar la primera fila que sí los tenga.
  const rowWithEmpresa = dataArray.find((d) => d.empresa) || dataArray[0];
  const emp = rowWithEmpresa.empresa || {};
  const currency = rowWithEmpresa.currency;
  const periodo = dataArray[0].periodo;
  const { grandSubtotalAlquileres, grandSubtotalAlquileresPartial, grandSubtotalAlquileresUnpaid, grandTotal, grandServiciosCobrado, grandPunitoriosCobrado, grandAlquilerCobrado, partialCount, unpaidCount } = computeGrandTotals(dataArray);

  const propertyBlocks = dataArray.map((data) => {
    const conceptosFiltered = data.conceptos.filter(c => !(c.concepto.includes('Punitorios') && c.importe === 0));
    const addr = [data.propiedad.direccion, data.propiedad.piso ? `Piso ${data.propiedad.piso}` : null, data.propiedad.depto].filter(Boolean).join(', ');

    const rows = conceptosFiltered.map(c => {
      const label = c.concepto.includes('Punitorios (0') ? 'Punitorios' : c.concepto;
      const boldStyle = c.isAjuste ? 'font-weight:bold;' : '';
      return `<tr><td style="padding:3px 20px;font-family:Arial;font-size:9pt;color:#666;${boldStyle}">${escHtml(label)}</td><td style="padding:3px 10px;font-family:Arial;font-size:9pt;color:#333;text-align:right;${boldStyle}">${fmt(c.importe, currency)}</td></tr>`;
    }).join('');

    const statusColors = {
      'PAGADO': '#228B22', 'PAGO PARCIAL': '#8B6914',
      'NO COBRADO': '#CC0000', 'SALDO A FAVOR': '#0066CC',
      'SOLO DEUDAS ANTERIORES': '#0066CC',
    };
    const statusColor = statusColors[data.paymentStatus] || '#666';
    const statusBadge = `<span style="font-family:Arial;font-size:8pt;font-weight:bold;color:${statusColor};margin-left:8px">${data.paymentStatus}</span>`;

    const borderColor = data.paymentStatus === 'NO COBRADO' ? '#FFCCCC'
      : data.paymentStatus === 'PAGO PARCIAL' ? '#FFE0A0'
      : data.paymentStatus === 'SALDO A FAVOR' ? '#A0D0FF' : '#E0E0E0';

    // Payment breakdown rows (only where value > 0)
    const amtPaid = data.amountPaid || 0;
    let breakdownHtml = '';
    if (amtPaid > 0) {
      const bRows = [];
      bRows.push(`<tr><td style="padding:2px 20px;font-family:Arial;font-size:8pt;font-weight:bold;color:#333">Abonado</td><td style="padding:2px 10px;font-family:Arial;font-size:8pt;font-weight:bold;color:#333;text-align:right">${fmt(amtPaid, currency)}</td></tr>`);
      if ((data.pendingAmount || 0) > 0) {
        bRows.push(`<tr><td style="padding:2px 20px;font-family:Arial;font-size:8pt;color:#CC0000">Pendiente</td><td style="padding:2px 10px;font-family:Arial;font-size:8pt;font-weight:bold;color:#CC0000;text-align:right">${fmt(data.pendingAmount, currency)}</td></tr>`);
      }
      if ((data.saldoAFavor || 0) > 0) {
        bRows.push(`<tr><td style="padding:2px 20px;font-family:Arial;font-size:8pt;font-weight:bold;color:#0066CC">Saldo a favor</td><td style="padding:2px 10px;font-family:Arial;font-size:8pt;font-weight:bold;color:#0066CC;text-align:right">${fmt(data.saldoAFavor, currency)}</td></tr>`);
      }
      breakdownHtml = `<table style="width:100%;margin-top:4px;border-top:1px solid #E0E0E0;padding-top:4px">${bRows.join('')}</table>`;
    }

    // Total combinado sin abonar: deudas anteriores + mes actual impago
    let sinAbonarHtml = '';
    if ((data.totalDeuda || 0) > 0 && (data.pendingAmount || 0) > 0) {
      sinAbonarHtml = `<div style="margin-top:4px;padding:4px 8px;background:#FBEAEA;display:flex;justify-content:space-between">
        <strong style="font-family:Arial;font-size:9pt;color:#CC0000">TOTAL SIN ABONAR (deudas + mes actual)</strong>
        <strong style="font-family:Arial;font-size:9pt;color:#CC0000">${fmt(data.totalSinAbonar, currency)}</strong>
      </div>`;
    }

    // Cobrado de deudas anteriores (vista de caja del período) — desglose completo,
    // línea por línea, igual que un pago del mes actual.
    let cobradosHtml = '';
    const cobr = data.cobradoOtrosPeriodos;
    if (cobr && cobr.total > 0) {
      const cRows = cobr.detalle.map(d => {
        const estadoLabel = d.saldada ? 'Deuda saldada' : 'Pago parcial de deuda';
        const diasLabel = d.dias > 0 ? ` (${d.dias} días de atraso)` : '';
        const conceptoRows = (d.conceptos || []).map(c =>
          `<tr><td style="padding:1px 32px;font-family:Arial;font-size:8pt;color:#666">${escHtml(c.label)}</td><td style="padding:1px 10px;font-family:Arial;font-size:8pt;color:#333;text-align:right">${fmt(c.monto, currency)}</td></tr>`
        ).join('');
        return `<tr><td colspan="2" style="padding:3px 20px 1px;font-family:Arial;font-size:8pt;font-weight:bold;font-style:italic;color:#0066CC">${escHtml(estadoLabel)} · ${escHtml(d.periodLabel)}${escHtml(diasLabel)}</td></tr>
        ${conceptoRows}
        <tr><td style="padding:1px 32px;font-family:Arial;font-size:8pt;font-weight:bold;color:#333">Cobrado</td><td style="padding:1px 10px;font-family:Arial;font-size:8pt;font-weight:bold;color:#333;text-align:right">${fmt(d.monto, currency)}</td></tr>`;
      }).join('');
      cobradosHtml = `<table style="width:100%;margin-top:4px;border-top:1px solid #A0D0FF;padding-top:4px">
        <tr><td colspan="2" style="padding:2px 12px;font-family:Arial;font-size:8pt;font-weight:bold;color:#0066CC">Cobrado de deudas anteriores (en ${escHtml(data.periodo.label)})</td></tr>
        ${cRows}
        <tr><td style="padding:2px 12px;font-family:Arial;font-size:8pt;font-weight:bold;color:#0066CC">Total cobrado períodos anteriores</td><td style="padding:2px 10px;font-family:Arial;font-size:8pt;font-weight:bold;color:#0066CC;text-align:right">${fmt(cobr.total, currency)}</td></tr>
      </table>`;
    }

    return `
    <div style="margin-bottom:10px;padding:10px;background:#FAFAFA;border:1px solid ${borderColor};page-break-inside:avoid;break-inside:avoid">
      <div style="display:flex;justify-content:space-between">
        <div>
          <strong style="font-family:Arial;font-size:10pt;color:#000">${escHtml(addr)}</strong>${statusBadge}<br>
          <span style="font-family:Arial;font-size:9pt;color:#666">${escHtml(data.inquilino.nombre)}</span>
        </div>
        <strong style="font-family:Arial;font-size:11pt;color:${data.paymentStatus === 'NO COBRADO' ? '#CC0000' : '#000'}">
          ${data.paymentStatus === 'PAGO PARCIAL' ? `${fmt(data.amountPaid || 0, currency)} <span style="font-weight:normal;font-size:9pt;color:#666">/ ${fmt(data.total, currency)}</span>` : fmt(data.total, currency)}
        </strong>
      </div>
      <table style="width:100%;margin-top:6px">${rows}</table>${sinAbonarHtml}${breakdownHtml}${cobradosHtml}
    </div>`;
  }).join('');

  return `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><title>Liquidación General - ${escHtml(periodo.label)}</title></head>
<body style="margin:20mm;font-family:Arial,sans-serif;color:#000;max-width:700px">
  <div style="border-bottom:2px solid #000;padding-bottom:10px;margin-bottom:20px">
    <h1 style="font-family:Arial;font-size:14pt;color:#000;margin:0">${escHtml(emp.nombre || 'Inmobiliaria')}</h1>
    <p style="font-family:Arial;font-size:8pt;color:#666;margin:4px 0">${escHtml([emp.email, emp.telefono, emp.direccion].filter(Boolean).join(' | '))}</p>
  </div>
  <h2 style="font-family:Arial;font-size:13pt;color:#000;letter-spacing:1.5px;margin:0 0 4px">LIQUIDACIÓN GENERAL</h2>
  <p style="font-family:Arial;font-size:9pt;color:#666;margin:0 0 15px">${escHtml(periodo.label)} &middot; ${dataArray.length} propiedades</p>
  <hr style="border:none;border-top:1px solid #000;margin-bottom:15px">
  ${propertyBlocks}
  <div style="background:#000;color:#FFF;padding:10px;margin-top:15px">
    <strong style="font-family:Arial;font-size:13pt">TOTAL ALQUILERES COBRADOS</strong>
    <strong style="font-family:Arial;font-size:13pt;float:right">${fmt(grandSubtotalAlquileres, currency)}</strong>
  </div>
  <p style="font-family:Arial;font-size:8pt;color:#333;font-style:italic;margin:6px 0 2px 0">Son: ${escHtml(numeroATexto(grandSubtotalAlquileres))}</p>



  <div style="background:#000;color:#FFF;padding:10px;margin-top:15px">
    <strong style="font-family:Arial;font-size:13pt">TOTAL</strong>
    <strong style="font-family:Arial;font-size:13pt;float:right">${fmt(grandTotal, currency)}</strong>
  </div>
  <p style="font-family:Arial;font-size:8pt;color:#333;font-style:italic;margin:6px 0 2px 0">Son: ${escHtml(numeroATexto(grandTotal))}</p>
  ${(() => {
    const firstHon = dataArray.find(d => d.honorarios);
    if (!firstHon) return '';
    const totalHon = dataArray.reduce((s, d) => s + (d.honorariosCobrado || 0), 0);
    const totalHonLetras = numeroATexto(totalHon);
    const honPct = firstHon.honorarios.porcentaje;
    const totalAlquiler = dataArray.reduce((s, d) => s + (d.honorarios?.montoAlquiler || 0), 0);

    // Aggregate gastos from paid + partial rows
    const allGastos = dataArray.filter(d => d.paymentStatus !== 'NO COBRADO').flatMap(d => d.honorarios?.gastosAMiCargo || []);
    const gastosGrouped = [];
    for (const g of allGastos) {
      const ex = gastosGrouped.find(x => x.concepto === g.concepto);
      if (ex) { ex.importe += g.importe; }
      else gastosGrouped.push({ ...g });
    }

    const alquilerRow = honPct > 0
      ? `<tr><td style="padding:4px 10px;font-family:Arial;font-size:10pt;color:#333">Honorarios alquiler (${honPct}%)</td><td style="padding:4px 10px;font-family:Arial;font-size:10pt;color:#333;text-align:right">${fmt(totalAlquiler, currency)}</td></tr>` : '';
    const gastosRows = gastosGrouped.map(g =>
      `<tr><td style="padding:4px 10px 4px 20px;font-family:Arial;font-size:10pt;color:#555">${escHtml(g.concepto)}</td><td style="padding:4px 10px;font-family:Arial;font-size:10pt;color:#333;text-align:right">${fmt(g.importe, currency)}</td></tr>`
    ).join('');
    const sep = gastosGrouped.length > 0 ? `<tr><td colspan="2" style="border-top:1px solid #E0E0E0;padding:0"></td></tr>` : '';

    return `
  <div style="margin-top:12px;padding:10px;background:#FAFAFA;border:1px solid #E0E0E0">
    <p style="font-family:Arial;font-size:9pt;color:#666;font-weight:bold;margin:0 0 6px 0;letter-spacing:0.5px">HONORARIOS</p>
    <table style="width:100%;border-collapse:collapse">${alquilerRow}${gastosRows}${sep}
      <tr><td style="padding:6px 10px;font-family:Arial;font-size:11pt;font-weight:bold;color:#000">TOTAL HONORARIOS</td><td style="padding:6px 10px;font-family:Arial;font-size:11pt;font-weight:bold;color:#000;text-align:right">${fmt(totalHon, currency)}</td></tr>
    </table>
    ${totalHonLetras ? `<p style="font-family:Arial;font-size:8pt;color:#333;font-style:italic;margin:4px 0 0 0">Son: ${escHtml(totalHonLetras)}</p>` : ''}
  </div>`;
  })()}
  ${emp.banco && (emp.banco.cbu || emp.banco.alias) ? `
  <div style="margin-top:16px;padding:10px;background:#FAFAFA;border:1px solid #E0E0E0">
    <p style="font-family:Arial;font-size:10pt;font-weight:bold;margin:0 0 8px 0">Datos para Transferencia de Honorarios</p>
    ${emp.banco.nombre ? `<p style="font-family:Arial;font-size:9pt;margin:2px 0"><span style="color:#666">Banco:</span> ${escHtml(emp.banco.nombre)}</p>` : ''}
    ${emp.banco.titular ? `<p style="font-family:Arial;font-size:9pt;margin:2px 0"><span style="color:#666">Titular:</span> ${escHtml(emp.banco.titular)}</p>` : ''}
    ${emp.banco.cuit ? `<p style="font-family:Arial;font-size:9pt;margin:2px 0"><span style="color:#666">CUIT:</span> ${escHtml(emp.banco.cuit)}</p>` : ''}
    ${emp.banco.tipoCuenta ? `<p style="font-family:Arial;font-size:9pt;margin:2px 0"><span style="color:#666">Tipo:</span> ${escHtml(emp.banco.tipoCuenta)}</p>` : ''}
    ${emp.banco.cbu ? `<p style="font-family:Arial;font-size:9pt;margin:2px 0"><span style="color:#666">CBU:</span> ${escHtml(emp.banco.cbu)}</p>` : ''}
    ${emp.banco.alias ? `<p style="font-family:Arial;font-size:9pt;margin:2px 0"><span style="color:#666">Alias:</span> ${escHtml(emp.banco.alias)}</p>` : ''}
  </div>` : ''}
  <div style="margin-top:30px;border-top:1px solid #E0E0E0;padding-top:8px">
    <p style="font-family:Arial;font-size:7pt;color:#999">Generado por ${escHtml(emp.nombre || 'Inmobiliaria')}${emp.cuit ? ` | CUIT ${escHtml(emp.cuit)}` : ''}</p>
  </div>
</body></html>`;
};

// ============================================
// PAGO EFECTIVO HTML (Recibo)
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
  generateLiquidacionHTML,
  generateLiquidacionAllHTML,
  generatePagoEfectivoHTML,
  generatePagoEfectivoAllHTML,
};
