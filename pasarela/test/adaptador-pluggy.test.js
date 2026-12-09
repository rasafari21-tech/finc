/**
 * Adaptador de Pluggy: de su API al contrato neutro, con datos ficticios que
 * imitan la forma observada en la conexión real.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { crearProveedorPluggy, normalizar, estadoNeutro } from '../src/adaptadores/pluggy.js';
import { validarMovimiento, ErrorProveedor } from '../src/proveedor.js';
import { crearFetchPluggy, transaccionesCorriente, CPF_PROPIO, CPF_TERCERO, CNPJ_COMERCIO } from './apoyo/pluggy-falso.js';

const CORRIENTE = { id: 'acc-corriente', type: 'BANK' };
const TARJETA = { id: 'acc-tarjeta', type: 'CREDIT' };
const tx = (id) => transaccionesCorriente().find((t) => t.id === id);

function proveedor(op) {
  const falso = crearFetchPluggy(op);
  return { p: crearProveedorPluggy({ clientId: 'id', clientSecret: 'secreto', itemId: 'item-ficticio', fetch: falso.fetch }), falso };
}

test('Pix enviado: débito, importe positivo en céntimos, contraparte = receptor', async () => {
  const m = await normalizar(tx('tx-pix-out'), CORRIENTE);
  assert.deepEqual(validarMovimiento(m), []);
  assert.equal(m.idExterno, 'pluggy:tx-pix-out');
  assert.equal(m.sentido, 'debito');
  assert.equal(m.importeCents, 4590);
  assert.equal(m.metodo, 'pix');
  assert.equal(m.contraparte.documento, CPF_TERCERO);
  assert.equal(m.titular.documento, CPF_PROPIO);
  assert.equal(m.contraparte.cuenta, '2222');
});

test('Pix recibido: crédito, contraparte = pagador', async () => {
  const m = await normalizar(tx('tx-pix-in'), CORRIENTE);
  assert.equal(m.sentido, 'credito');
  assert.equal(m.importeCents, 12000);
  assert.equal(m.contraparte.documento, CPF_TERCERO);
});

test('el sentido sale de type, no del signo', async () => {
  const raro = { ...tx('tx-pix-in'), amount: -120 }; // signo incoherente a propósito
  const m = await normalizar(raro, CORRIENTE);
  assert.equal(m.sentido, 'credito');
  assert.equal(m.importeCents, 12000);
});

test('aporte y rescate de Caixinha: los dos son «inversion», distintos por sentido', async () => {
  const aporte = await normalizar(tx('tx-aporte'), CORRIENTE);
  const rescate = await normalizar(tx('tx-rescate'), CORRIENTE);
  assert.equal(aporte.metodo, 'inversion');
  assert.equal(rescate.metodo, 'inversion');
  assert.equal(aporte.operacion, 'RESGATE_APLIC_FINANCEIRA');
  assert.equal(aporte.sentido, 'debito');
  assert.equal(rescate.sentido, 'credito');
});

test('compra en comercio: datos del merchant', async () => {
  const m = await normalizar(tx('tx-mercado'), CORRIENTE);
  assert.deepEqual(m.comercio, { nombre: 'Mercado Ficticio LTDA', cnpj: CNPJ_COMERCIO, cnae: '4711302', categoria: 'Groceries' });
  assert.equal(m.categoriaProveedor, 'Groceries');
});

test('compra con débito: método tarjeta, sin contraparte', async () => {
  const m = await normalizar(tx('tx-debito'), CORRIENTE);
  assert.equal(m.metodo, 'tarjeta');
  assert.equal(m.contraparte, null);
});

test('la fecha local es la de São Paulo, no la UTC', async () => {
  const m = await normalizar(tx('tx-medianoche'), CORRIENTE);
  assert.equal(m.fechaISO.slice(0, 10), '2026-12-01');
  assert.equal(m.localDate, '2026-11-30');
});

test('cuota de tarjeta pendiente', async () => {
  const cuota = { id: 'c', description: 'Loja 2/3', amount: 33.33, date: '2026-11-10T16:00:00Z', type: 'DEBIT', status: 'PENDING', creditCardMetadata: { installmentNumber: 2, totalInstallments: 3, purchaseDate: '2026-10-10T00:00:00Z' } };
  const m = await normalizar(cuota, TARJETA);
  assert.equal(m.tipoCuenta, 'tarjeta');
  assert.equal(m.estado, 'pendiente');
  assert.equal(m.metodo, 'tarjeta');
  assert.deepEqual(m.tarjeta, { facturaId: null, cuota: 2, totalCuotas: 3, fechaCompra: '2026-10-10' });
});

test('la huella ignora tildes, mayúsculas y espacios', async () => {
  const a = await normalizar({ ...tx('tx-aporte'), id: 'a' }, CORRIENTE);
  const b = await normalizar({ ...tx('tx-aporte'), id: 'b', description: '  APLICACAO   rdb ' }, CORRIENTE);
  assert.equal(a.huella, b.huella);
  assert.notEqual(a.idExterno, b.idExterno);
});

test('el estado del item se traduce al neutro', () => {
  assert.equal(estadoNeutro({ status: 'UPDATED' }), 'ACTIVA');
  assert.equal(estadoNeutro({ status: 'UPDATING' }), 'ACTUALIZANDO');
  assert.equal(estadoNeutro({ status: 'LOGIN_ERROR' }), 'REQUIERE_AUTORIZACION');
  assert.equal(estadoNeutro({ status: 'OUTDATED' }), 'ERROR');
});

test('estadoConexion: fechas del item, sin descargar movimientos', async () => {
  const { p, falso } = proveedor();
  const e = await p.estadoConexion();
  assert.equal(e.estado, 'ACTIVA');
  assert.equal(e.ultimoRefresco, '2026-12-09T17:35:45.756Z');
  assert.equal(e.consentimientoCaduca, '2027-12-09T17:35:51.716Z');
  assert.ok(!falso.llamadas.some((l) => l.includes('transactions')));
});

test('movimientos: usa /v2/transactions con cursor y sin pageSize', async () => {
  const { p, falso } = proveedor({ porPagina: 3 });
  const movs = await p.movimientos();
  assert.equal(movs.length, transaccionesCorriente().length + 1);
  assert.ok(falso.llamadas.some((l) => l.includes('/v2/transactions') && l.includes('cursor=3')));
  assert.ok(!falso.llamadas.some((l) => l.startsWith('GET /transactions')));
  assert.ok(!falso.llamadas.some((l) => l.includes('pageSize')));
  for (const m of movs) assert.deepEqual(validarMovimiento(m), [], m.idExterno);
});

test('la apiKey se reutiliza: una sola autenticación por ciclo', async () => {
  const { p, falso } = proveedor();
  await p.estadoConexion();
  await p.movimientos();
  assert.equal(falso.llamadas.filter((l) => l.startsWith('POST /auth')).length, 1);
});

test('credenciales rechazadas: error con código estable, sin secretos', async () => {
  const { p } = proveedor({ authStatus: 401 });
  await assert.rejects(p.estadoConexion(), (e) => e instanceof ErrorProveedor && e.codigo === 'AUTH_401' && e.detalle === 'CLIENT_SECRET_EXPIRED' && !String(e.message).includes('secreto'));
});

test('fallo del servidor de Pluggy: HTTP_500', async () => {
  const { p } = proveedor({ fallarEn: '/v2/transactions' });
  await assert.rejects(p.movimientos(), (e) => e.codigo === 'HTTP_500');
});
