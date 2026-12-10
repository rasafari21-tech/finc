/**
 * Rutas del Worker: emparejar, token, CORS, estado, sync y revocar.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { crearD1 } from './apoyo/d1.js';
import { crearFetchPluggy } from './apoyo/pluggy-falso.js';
import { atender } from '../src/index.js';
import { crearAlmacen } from '../src/almacen.js';
import { crearProveedorPluggy } from '../src/adaptadores/pluggy.js';
import { cifrar, descifrar, generarParDispositivo, importarClavePublica } from '../src/cifrado.js';
import { ejecutarCiclo } from '../src/sincronizar.js';

const ORIGEN = 'https://rasafari21-tech.github.io';
const CODIGO = 'codigo-de-emparejar-ficticio-largo';

function entorno() {
  return { DB: crearD1(), ORIGEN_PWA: ORIGEN, CODIGO_EMPAREJAR: CODIGO, PLUGGY_CLIENT_ID: 'id', PLUGGY_CLIENT_SECRET: 's', PLUGGY_ITEM_ID: 'item-ficticio' };
}

function pedir(env, metodo, ruta, { cuerpo, token, origen = ORIGEN } = {}) {
  const headers = { Origin: origen };
  if (cuerpo) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  return atender(new Request(`https://pasarela.ejemplo${ruta}`, { method: metodo, headers, body: cuerpo ? JSON.stringify(cuerpo) : undefined }), env);
}

async function emparejado() {
  const env = entorno();
  const par = await generarParDispositivo();
  const r = await pedir(env, 'POST', '/emparejar', { cuerpo: { codigo: CODIGO, clavePublica: par.publicaJwk } });
  const { token } = await r.json();
  return { env, par, token };
}

/** Importa con el Pluggy falso, como haría el cron. */
async function importar(env) {
  const proveedor = crearProveedorPluggy({ clientId: 'id', clientSecret: 's', itemId: 'item-ficticio', fetch: crearFetchPluggy().fetch });
  return ejecutarCiclo({ almacen: crearAlmacen(env.DB), proveedor, cifrar, importarClave: importarClavePublica });
}

test('emparejar con código erróneo: 403', async () => {
  const env = entorno();
  const par = await generarParDispositivo();
  const r = await pedir(env, 'POST', '/emparejar', { cuerpo: { codigo: 'otro', clavePublica: par.publicaJwk } });
  assert.equal(r.status, 403);
});

test('pasarela sin código configurado (o demasiado corto): 503 PASARELA_SIN_CODIGO', async () => {
  const par = await generarParDispositivo();
  for (const CODIGO_EMPAREJAR of ['corto', undefined, '']) {
    const env = { ...entorno(), CODIGO_EMPAREJAR };
    const r = await pedir(env, 'POST', '/emparejar', { cuerpo: { codigo: 'corto', clavePublica: par.publicaJwk } });
    assert.equal(r.status, 503);
    assert.equal((await r.json()).error, 'PASARELA_SIN_CODIGO');
  }
});

test('emparejar con clave inválida: 400', async () => {
  const r = await pedir(entorno(), 'POST', '/emparejar', { cuerpo: { codigo: CODIGO, clavePublica: { kty: 'RSA' } } });
  assert.equal(r.status, 400);
});

test('emparejar: devuelve token y en D1 solo queda su hash', async () => {
  const { env, token } = await emparejado();
  assert.ok(token && token.length >= 40);
  const filas = env.DB.crudo.prepare('SELECT valor FROM estado').all();
  assert.ok(!JSON.stringify(filas).includes(token));
});

test('sin token o con token falso: 401', async () => {
  const { env } = await emparejado();
  assert.equal((await pedir(env, 'GET', '/estado')).status, 401);
  assert.equal((await pedir(env, 'GET', '/sync', { token: 'falso' })).status, 401);
});

test('CORS solo para el origen de la PWA', async () => {
  const { env, token } = await emparejado();
  const bueno = await pedir(env, 'GET', '/estado', { token });
  assert.equal(bueno.headers.get('Access-Control-Allow-Origin'), ORIGEN);
  const malo = await pedir(env, 'GET', '/estado', { token, origen: 'https://otro.ejemplo' });
  assert.equal(malo.headers.get('Access-Control-Allow-Origin'), null);
  const pre = await pedir(env, 'OPTIONS', '/sync');
  assert.equal(pre.status, 204);
  assert.match(pre.headers.get('Access-Control-Allow-Headers'), /Authorization/);
});

test('estado y sync tras importar: el iPhone descifra lo que recibe', async () => {
  const { env, par, token } = await emparejado();
  await importar(env);

  const estado = await (await pedir(env, 'GET', '/estado', { token })).json();
  assert.equal(estado.estado, 'ACTIVA');
  assert.ok(estado.movimientos > 0);
  assert.equal(estado.consentimientoCaduca, '2027-12-09T17:35:51.716Z');
  assert.ok(!JSON.stringify(estado).match(/importe|Ficticio/));

  const pagina = await (await pedir(env, 'GET', '/sync?desde=0&limite=4', { token })).json();
  assert.equal(pagina.movimientos.length, 4);
  assert.equal(pagina.hayMas, true);
  const mov = JSON.parse(await descifrar(pagina.movimientos[0].cuerpo, par.privada, pagina.movimientos[0].idExterno));
  assert.equal(mov.proveedor, 'pluggy');

  const resto = await (await pedir(env, 'GET', `/sync?desde=${pagina.cursor}&limite=500`, { token })).json();
  assert.equal(resto.hayMas, false);
  assert.equal(pagina.movimientos.length + resto.movimientos.length, estado.movimientos);
});

test('reemparejar invalida el token anterior y vacía lo cifrado para la clave vieja', async () => {
  const { env, token } = await emparejado();
  await importar(env);
  const nuevo = await generarParDispositivo();
  const r = await pedir(env, 'POST', '/emparejar', { cuerpo: { codigo: CODIGO, clavePublica: nuevo.publicaJwk } });
  assert.equal(r.status, 200);
  assert.equal((await pedir(env, 'GET', '/estado', { token })).status, 401);
  assert.equal(env.DB.crudo.prepare('SELECT COUNT(*) AS n FROM movimientos').get().n, 0);
});

test('revocar: vacía todo y el token deja de valer', async () => {
  const { env, token } = await emparejado();
  await importar(env);
  const r = await pedir(env, 'POST', '/revocar', { token });
  assert.equal(r.status, 200);
  assert.equal(env.DB.crudo.prepare('SELECT COUNT(*) AS n FROM movimientos').get().n, 0);
  assert.equal((await pedir(env, 'GET', '/estado', { token })).status, 401);
});

test('ruta desconocida: 404 (tras autenticar)', async () => {
  const { env, token } = await emparejado();
  assert.equal((await pedir(env, 'GET', '/nada', { token })).status, 404);
});

test('emparejar: espacios al borde y forma Unicode no impiden coincidir', async () => {
  const env = { ...entorno(), CODIGO_EMPAREJAR: '  frase-de-emparejar-con-tilde-é-larga ' };
  const par = await generarParDispositivo();
  const conEspacios = await pedir(env, 'POST', '/emparejar', { cuerpo: { codigo: 'frase-de-emparejar-con-tilde-é-larga  ', clavePublica: par.publicaJwk } });
  assert.equal(conEspacios.status, 200);
  const otraLetra = await pedir(env, 'POST', '/emparejar', { cuerpo: { codigo: 'frase-de-emparejar-con-tilde-é-larg0', clavePublica: par.publicaJwk } });
  assert.equal(otraLetra.status, 403);
});

test('emparejar: lo que el teclado del iPhone cambia solo no impide coincidir', async () => {
  const { limpiarCodigo } = await import('../src/acceso.js');
  const guardado = 'mi frase-de emparejar "finc" don\'t 2026';
  for (const tecleado of [
    'Mi frase—de emparejar “finc” don’t 2026',   // mayúscula inicial, guion largo, comillas curvas
    'mi frase–de  emparejar "finc" don\'t 2026. ', // guion medio, doble espacio, punto final
    'mifrase-deemparejar"finc"don\'t2026',          // sin espacios
  ]) {
    assert.equal(limpiarCodigo(tecleado), limpiarCodigo(guardado), tecleado);
  }
  assert.notEqual(limpiarCodigo('mi frase-de emparejar "finc" don\'t 2027'), limpiarCodigo(guardado));
});

test('código de un solo uso: vale 15 minutos tras el primer uso, después no; revocar no lo reactiva', async () => {
  const env = entorno();
  const par = await generarParDispositivo();
  const real = Date.now;
  try {
    const t0 = real();
    Date.now = () => t0;
    assert.equal((await pedir(env, 'POST', '/emparejar', { cuerpo: { codigo: CODIGO, clavePublica: par.publicaJwk } })).status, 200);
    Date.now = () => t0 + 10 * 60_000; // reintento dentro del margen
    const r2 = await pedir(env, 'POST', '/emparejar', { cuerpo: { codigo: CODIGO, clavePublica: par.publicaJwk } });
    assert.equal(r2.status, 200);
    const { token } = await r2.json();
    Date.now = () => t0 + 16 * 60_000;
    const r3 = await pedir(env, 'POST', '/emparejar', { cuerpo: { codigo: CODIGO, clavePublica: par.publicaJwk } });
    assert.equal(r3.status, 403);
    assert.equal((await r3.json()).error, 'CODIGO_YA_USADO');
    await pedir(env, 'POST', '/revocar', { token });
    assert.equal((await pedir(env, 'POST', '/emparejar', { cuerpo: { codigo: CODIGO, clavePublica: par.publicaJwk } })).status, 403);
  } finally {
    Date.now = real;
  }
});

test('emparejar: una frase con espacios de 24+ caracteres vale aunque sin espacios sea más corta', async () => {
  const env = { ...entorno(), CODIGO_EMPAREJAR: 'mi casa es azul y roja ok' };
  const par = await generarParDispositivo();
  const r = await pedir(env, 'POST', '/emparejar', { cuerpo: { codigo: 'Mi casa es azul y roja ok', clavePublica: par.publicaJwk } });
  assert.equal(r.status, 200);
});

test('/salud: sin token, sin datos; solo estado', async () => {
  const { env } = await emparejado();
  await importar(env);
  const r = await pedir(env, 'GET', '/salud');
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.emparejado, true);
  assert.equal(j.tieneMovimientos, true);
  assert.equal(j.estado, 'ACTIVA');
  assert.ok(!JSON.stringify(j).match(/Ficticio|importe|\d{3}\.\d{3}/));
});
