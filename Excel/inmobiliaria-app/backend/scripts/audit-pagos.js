#!/usr/bin/env node
/**
 * Auditoría de SOLO LECTURA de cómo quedaron guardados los pagos (ver src/utils/auditPagos.js).
 *
 *   TZ=UTC DATABASE_URL=<copia local> node scripts/audit-pagos.js [--json salida.json] [--group <id>]
 *
 * Códigos:
 *   A1 conceptos de un recibo ≠ monto del recibo     A5 pago de deuda sin recibo espejo (o al revés)
 *   A2 concepto cobrado por encima de lo cargado     A6 mes saldado con cargos mal cubiertos / sobrepago fantasma
 *   A3 amountPaid ≠ suma de recibos                  A7 mora cobrada en 2+ recibos del mismo día
 *   A4 Deuda ≠ suma de sus pagos / espejos           A8 mora cobrada > mora adeudada al pagar
 *   A9 servicio cargado después del primer pago y cobrado con otra etiqueta
 * Sale con 1 si encuentra algo.
 */
'use strict';

if (process.env.TZ !== 'UTC') {
  console.error('ABORTADO: correr con TZ=UTC (igual que producción).');
  process.exit(2);
}
const fs = require('fs');
const prisma = require('../src/lib/prisma');
const { auditPagos } = require('../src/utils/auditPagos');

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : null;
};

(async () => {
  const res = await auditPagos(prisma, { groupId: arg('--group') });
  const counts = {};
  for (const r of res) for (const i of r.issues) counts[i.code] = (counts[i.code] || 0) + 1;
  console.log(`Meses con hallazgos: ${res.length}`, counts);
  for (const r of res) {
    console.log(`\n${r.group} · ${r.contrato} · ${r.periodo}`);
    for (const i of r.issues) console.log(`  [${i.code}] ${i.msg}`);
  }
  if (arg('--json')) fs.writeFileSync(arg('--json'), JSON.stringify(res, null, 1));
  await prisma.$disconnect();
  process.exit(res.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
