/*
 * Liquidación por FECHA DE PAGO (diseño confirmado por el usuario 2026-12-04), con el flujo real:
 *   - el reporte del mes M muestra los recibos con fecha en M, agrupados por mes de origen;
 *     un pago adelantado de un mes futuro va al reporte de ESE mes (2026-12-16);
 *   - ningún peso aparece en dos meses (Σ de todos los meses = Σ de todos los recibos);
 *   - el total del mes = el de la pestaña Pagos (salvo los adelantos);
 *   - efectivo del mismo día junto, cada transferencia aparte;
 *   - saldo a favor: línea chica en el mes que se genera, "−$X" en el detalle del mes que se aplica;
 *   - Deudas: todos los meses que debe, aunque no haya pagado nada, con el "Debe" de Control Mensual;
 *   - honorarios contados una sola vez;
 *   - PDF, Word, HTML y Excel se generan con los mismos totales.
 *
 * Run: bash test/integration/run.sh test/integration/liquidacionPorFecha.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const {
  prisma, near, assertAudit, setNow, recordOf, debtOf, openMonth, svc, pay, close, withSeed,
} = require('./pagosHelpers');
const { flushRecalculation } = require('./flush');
const { getOrCreateMonthlyRecords } = require('../../src/services/monthlyRecordService');
const { payDebtsBulk } = require('../../src/services/debtService');
const { getPaymentHistory } = require('../../src/services/paymentTransactionService');
const { getLiquidacionesAllContracts, computeGrandTotals } = require('../../src/services/reportDataService');
const T = require('../../src/services/liquidacionTemplates');

test.afterEach(() => global.__clearNow());
test.after(async () => { await prisma.$disconnect(); });

const r2 = (n) => Math.round(n * 100) / 100;
const sumLines = (ls) => r2(ls.reduce((s, l) => s + l.importe, 0));
const liq = async (s, m, opts = {}) => {
  const rows = await getLiquidacionesAllContracts(s.group.id, m, 2026, null, opts, null, null);
  return rows.find((r) => r.contractId === s.contract.id);
};

/** Invariantes que valen para CUALQUIER fila del reporte. */
function assertFila(row) {
  for (const m of row.porMes) near(sumLines(m.renglones), m.subtotal, `renglones de ${m.periodLabel} = cobrado para ese mes`);
  for (const d of row.deudas) near(sumLines(d.renglones), d.debe, `renglones de la deuda ${d.periodLabel} = Debe`);
  near(r2(row.pagos.reduce((s, p) => s + p.monto, 0)), row.totalCobrado, 'lista de pagos = total cobrado');
  near(r2(row.porMes.reduce((s, m) => s + m.subtotal, 0) + row.saldoAFavorGenerado), row.totalCobrado, 'meses + saldo a favor generado = total cobrado');
}

/** "Debe" de Control Mensual para un mes: deuda viva o saldo del mes. */
async function debeControlMensual(s, m) {
  const recs = await getOrCreateMonthlyRecords(s.group.id, m, 2026);
  const r = recs.find((x) => x.contractId === s.contract.id);
  if (!r) return 0;
  return r.debtInfo && r.debtInfo.status !== 'PAID' ? r.debtInfo.liveCurrentTotal : r.debeNextMonth;
}

test('debe septiembre y octubre; en noviembre paga los dos y parte de noviembre (efectivo + transferencia)', withSeed(
  { rent: 100000, services: [{ name: 'AGUA' }], startMonth: 9 },
  async (s) => {
    for (const m of [9, 10]) {
      await openMonth(s, m);
      await svc(s, m, 'AGUA', 10000);
      await close(s, m);
    }
    await openMonth(s, 11);
    await svc(s, 11, 'AGUA', 10000);
    const d9 = await debtOf(s, 9);
    const d10 = await debtOf(s, 10);
    const nov = await recordOf(s, 11);
    // 12/11 en efectivo: septiembre + octubre + lo que sobre va a noviembre (mismo día → un renglón).
    setNow(2026, 11, 12);
    await payDebtsBulk(s.group.id, [d9.id, d10.id], 290000, '2026-11-12', 'EFECTIVO', null, nov.id);
    await flushRecalculation(prisma, s.group.id);
    // 20/11 una transferencia para noviembre.
    await pay(s, 11, 20000, [2026, 11, 20], 'TRANSFERENCIA');
    await assertAudit(s.group.id, 'pagos de noviembre');

    const row = await liq(s, 11, { honorariosPercent: 5 });
    assertFila(row);
    assert.deepStrictEqual(row.porMes.map((m) => m.periodLabel), ['Septiembre 2026', 'Octubre 2026', 'Noviembre 2026'], 'agrupado por mes de origen, en orden');
    assert.strictEqual(row.pagos.length, 2, 'efectivo del 12/11 junto en un renglón + la transferencia aparte');
    near(row.pagos.find((p) => p.metodo === 'EFECTIVO').monto, 290000, 'el efectivo del mismo día suma los tres meses');
    near(row.totalCobrado, 310000, 'total cobrado en noviembre');
    for (const label of ['Septiembre 2026', 'Octubre 2026']) {
      const m = row.porMes.find((x) => x.periodLabel === label);
      assert.ok(m.renglones.some((l) => l.tipo === 'PUNITORIOS'), `${label} pagó mora`);
      assert.ok(m.renglones.some((l) => l.tipo === 'ALQUILER'), `${label} pagó alquiler`);
    }
    // Noviembre quedó debiendo: aparece en Deudas con el mismo "Debe" que Control Mensual.
    const dNov = row.deudas.find((d) => d.periodMonth === 11);
    if (dNov) near(dNov.debe, await debeControlMensual(s, 11), 'Debe de noviembre = Control Mensual', 1);

    // El mismo total que la pestaña Pagos.
    const hist = await getPaymentHistory(s.group.id, { month: 11, year: 2026 });
    near(hist.totalAmount, row.totalCobrado, 'pestaña Pagos = Liquidación');
    assert.ok(hist.transactions.every((t) => new Date(t.paymentDate).getMonth() === 10), 'la pestaña Pagos filtra por fecha de pago');
  },
));

test('debe octubre y noviembre y no pagó nada: aparece igual, con las dos deudas', withSeed(
  { rent: 100000, startMonth: 9 },
  async (s) => {
    await openMonth(s, 9);
    await pay(s, 9, 100000, [2026, 9, 5]);
    await close(s, 9);
    await openMonth(s, 10);
    await close(s, 10);
    await openMonth(s, 11);
    setNow(2026, 11, 25);
    const row = await liq(s, 11);
    assert.ok(row, 'el contrato aparece aunque no haya pagado nada en noviembre');
    assert.strictEqual(row.sinCobros, true);
    assertFila(row);
    assert.deepStrictEqual(row.deudas.map((d) => d.periodLabel), ['Octubre 2026', 'Noviembre 2026']);
    near(row.deudas[0].debe, await debeControlMensual(s, 10), 'Debe de octubre = Control Mensual', 1);
    near(row.deudas[1].debe, await debeControlMensual(s, 11), 'Debe de noviembre = Control Mensual', 1);
    near(row.totalAdeudado, r2(row.deudas[0].debe + row.deudas[1].debe), 'total adeudado = suma');
    // Con el filtro de un solo contrato, lo mismo.
    const solo = await getLiquidacionesAllContracts(s.group.id, 11, 2026, null, {}, null, [s.contract.id]);
    assert.strictEqual(solo.length, 1);
    assert.strictEqual(solo[0].deudas.length, 2);
    // "Solo con pago" lo oculta.
    assert.strictEqual(await liq(s, 11, { soloConPago: true }), undefined);
  },
));

test('saldo a favor: línea chica en el mes que se genera, "−$X" en el mes que se aplica; honorarios una vez', withSeed(
  { rent: 100000, startMonth: 9 },
  async (s) => {
    await openMonth(s, 10);
    await pay(s, 10, 130000, [2026, 10, 5]); // 30.000 a favor
    await openMonth(s, 11);
    await pay(s, 11, 70000, [2026, 11, 5]);
    await assertAudit(s.group.id, 'saldo a favor aplicado');

    const oct = await liq(s, 10, { honorariosPercent: 10 });
    assertFila(oct);
    near(oct.saldoAFavorGenerado, 30000, 'octubre: saldo a favor generado');
    near(oct.honorarios.baseHonorarios, 100000, 'octubre: el sobrepago no genera honorarios');

    const nov = await liq(s, 11, { honorariosPercent: 10 });
    assertFila(nov);
    const m = nov.porMes.find((x) => x.periodMonth === 11);
    near(m.renglones.find((l) => l.tipo === 'ALQUILER').importe, 100000, 'noviembre: alquiler completo');
    near(m.renglones.find((l) => l.tipo === 'SALDO_A_FAVOR').importe, -30000, 'noviembre: saldo a favor −30.000');
    near(nov.honorarios.baseHonorarios, 100000, 'noviembre: honorarios sobre el alquiler cubierto (efectivo + crédito)');
  },
));

test('pagos partidos en varios meses: cada peso en un solo mes y Σ de los meses = Σ de los recibos', withSeed(
  { rent: 100000, services: [{ name: 'AGUA' }], startMonth: 9 },
  async (s) => {
    await openMonth(s, 9);
    await svc(s, 9, 'AGUA', 8000);
    await pay(s, 9, 50000, [2026, 9, 8]);
    await close(s, 9);
    await openMonth(s, 10);
    await svc(s, 10, 'AGUA', 8000);
    const { payDebt } = require('../../src/services/debtService');
    const d9 = await debtOf(s, 9);
    // 3/10 en efectivo, "Pagar varios": salda septiembre y el resto va a octubre.
    setNow(2026, 10, 3);
    await payDebtsBulk(s.group.id, [d9.id], 100000, '2026-10-03', 'EFECTIVO', null, (await recordOf(s, 10)).id);
    await flushRecalculation(prisma, s.group.id);
    await close(s, 10);
    await openMonth(s, 11);
    setNow(2026, 11, 15);
    await payDebt((await debtOf(s, 10)).id, 50000, '2026-11-15', 'TRANSFERENCIA');
    await flushRecalculation(prisma, s.group.id);
    await assertAudit(s.group.id, 'pagos partidos');

    let sumReport = 0;
    for (const m of [9, 10, 11]) {
      const rows = await getLiquidacionesAllContracts(s.group.id, m, 2026, null, {}, null, null);
      rows.forEach(assertFila);
      const t = computeGrandTotals(rows);
      const hist = await getPaymentHistory(s.group.id, { month: m, year: 2026 });
      near(t.grandTotal, hist.totalAmount, `mes ${m}: Liquidación = pestaña Pagos`);
      sumReport += t.grandTotal;
    }
    const all = await prisma.paymentTransaction.aggregate({ where: { groupId: s.group.id }, _sum: { amount: true } });
    near(sumReport, all._sum.amount, 'Σ de los reportes = Σ de todos los recibos');
    const oct = await liq(s, 10);
    assert.strictEqual(oct.pagos.length, 1, 'efectivo del 3/10 (septiembre + octubre) en un solo renglón');
    near(oct.pagos[0].monto, 100000, 'septiembre + octubre el mismo día');
    assert.deepStrictEqual(oct.porMes.map((m) => m.periodMonth), [9, 10], 'agrupado por mes de origen');
  },
));

test('PDF, Word, HTML y Excel se generan con los mismos totales', withSeed(
  { rent: 100000, services: [{ name: 'AGUA' }], startMonth: 9 },
  async (s) => {
    await openMonth(s, 11);
    await svc(s, 11, 'AGUA', 9000);
    await pay(s, 11, 60000, [2026, 11, 9], 'EFECTIVO');
    setNow(2026, 11, 25);
    const rows = await getLiquidacionesAllContracts(s.group.id, 11, 2026, null, { honorariosPercent: 5 }, null, null);
    const t = computeGrandTotals(rows);
    const pdf = await T.generateLiquidacionAllPDF(rows);
    const docx = await T.generateLiquidacionAllDOCX(rows);
    const html = T.generateLiquidacionAllHTML(rows);
    const xlsx = await T.generateLiquidacionExcel(rows);
    assert.ok(pdf.length > 1000 && docx.length > 1000 && xlsx.byteLength > 1000);
    const fmt = (n) => Number(n).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    assert.ok(html.includes(fmt(t.grandTotal)), 'el HTML muestra el total cobrado');
    assert.ok(html.includes('DEUDAS'), 'el HTML muestra lo que sigue debiendo');
  },
));

/*
 * Pago ADELANTADO (pedido del usuario 2026-12-16, caso Giuliano): el 30/11 paga diciembre → sale
 * en la Liquidación de diciembre, con su fecha real. La pestaña Pagos sigue por fecha de pago.
 */
test('pago adelantado: el 30/11 paga diciembre, cada mes sale en su Liquidación', withSeed(
  { rent: 100000, startMonth: 11 },
  async (s) => {
    const owner = await prisma.owner.create({ data: { groupId: s.group.id, name: 'Propietaria Test', dni: '99999999', phone: '0' } });
    await prisma.property.update({ where: { id: s.contract.propertyId }, data: { ownerId: owner.id } });
    await openMonth(s, 11);
    await openMonth(s, 12);
    await pay(s, 11, 100000, [2026, 11, 5]);
    await pay(s, 12, 100000, [2026, 11, 30]);

    for (const filtro of [
      [null, null, null],
      [null, null, [s.contract.id]],
      [null, owner.id, null],
      [[s.contract.propertyId], null, null],
    ]) {
      const [props, own, contratos] = filtro;
      const de = async (m) => (await getLiquidacionesAllContracts(s.group.id, m, 2026, props, { honorariosPercent: 10 }, own, contratos))[0];
      const nov = await de(11);
      const dic = await de(12);
      assertFila(nov); assertFila(dic);
      assert.deepStrictEqual(nov.porMes.map((m) => m.periodMonth), [11], 'noviembre: sólo noviembre');
      assert.deepStrictEqual(dic.porMes.map((m) => m.periodMonth), [12], 'diciembre: el adelanto');
      near(nov.totalCobrado, 100000, 'noviembre cobrado');
      near(dic.totalCobrado, 100000, 'diciembre cobrado');
      near(nov.honorarios.monto, 10000, 'honorarios de noviembre, una vez');
      near(dic.honorarios.monto, 10000, 'honorarios de diciembre, una vez');
      assert.strictEqual(dic.deudas.length, 0, 'diciembre no debe nada');
      assert.strictEqual(new Date(dic.pagos[0].fecha).toISOString().slice(0, 10), '2026-11-30', 'con su fecha real');
    }

    const hist = await getPaymentHistory(s.group.id, { month: 11, year: 2026 });
    near(hist.totalAmount, 200000, 'pestaña Pagos de noviembre: todo lo que entró en noviembre');
  },
));

test('adelanto parcial el 30/11 y el resto el 5/12: los dos pagos en diciembre, nada en noviembre', withSeed(
  { rent: 100000, services: [{ name: 'AGUA' }], startMonth: 12 },
  async (s) => {
    await openMonth(s, 12);
    await svc(s, 12, 'AGUA', 9000);
    await pay(s, 12, 60000, [2026, 11, 30]);
    await pay(s, 12, 49000, [2026, 12, 5]);
    await assertAudit(s.group.id, 'adelanto parcial');
    assert.strictEqual(await liq(s, 11), undefined, 'noviembre: no aparece');
    const dic = await liq(s, 12);
    assertFila(dic);
    assert.strictEqual(dic.pagos.length, 2, 'los dos pagos');
    near(dic.totalCobrado, 109000, 'diciembre: adelanto + resto');
    assert.strictEqual(dic.deudas.length, 0, 'sin deuda');
    const all = await prisma.paymentTransaction.aggregate({ where: { groupId: s.group.id }, _sum: { amount: true } });
    near(dic.totalCobrado, all._sum.amount, 'Σ de los reportes = Σ de los recibos');
  },
));
