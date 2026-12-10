/**
 * De punta a punta (Fase 7c): Pluggy falso → Worker real sobre SQLite →
 * PWA real (cliente de pasarela, bandeja, comandos de FINC) en memoria.
 * Datos ficticios.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { crearD1 } from '../pasarela/test/apoyo/d1.js';
import { crearFetchPluggy, transaccionesCorriente } from '../pasarela/test/apoyo/pluggy-falso.js';
import { atender } from '../pasarela/src/index.js';
import { crearAlmacen } from '../pasarela/src/almacen.js';
import { crearProveedorPluggy } from '../pasarela/src/adaptadores/pluggy.js';
import { cifrar, importarClavePublica } from '../pasarela/src/cifrado.js';
import { ejecutarCiclo } from '../pasarela/src/sincronizar.js';
import { crearClasificador } from '../src/dominio/banco/clasificar.js';

import { crearMotorMemoria } from '../src/datos/motor-memoria.js';
import { crearBovedaInerte } from '../src/datos/boveda.js';
import { crearRepo } from '../src/datos/repo.js';
import { crearComandos } from '../src/app/comandos.js';
import { crearBanco } from '../src/app/banco.js';
import { crearPasarela } from '../src/app/pasarela.js';
import { relojFalso } from '../src/app/reloj.js';

const URL_PASARELA = 'https://pasarela.ejemplo';
const CODIGO = 'codigo-de-emparejar-ficticio-largo';

async function montar({ pluggy = {} } = {}) {
  const env = { DB: crearD1(), ORIGEN_PWA: 'https://finc.ejemplo', CODIGO_EMPAREJAR: CODIGO, PLUGGY_CLIENT_ID: 'id', PLUGGY_CLIENT_SECRET: 's', PLUGGY_ITEM_ID: 'item-ficticio' };
  let cortarRed = false;
  const fetchPwa = async (url, init) => {
    if (cortarRed) throw new TypeError('Failed to fetch');
    return atender(new Request(url, init), env);
  };

  // El cron, con el Pluggy falso (los datos ficticios son de noviembre de 2026).
  let opPluggy = pluggy;
  const cron = (op = {}) =>
    ejecutarCiclo({
      almacen: crearAlmacen(env.DB),
      proveedor: crearProveedorPluggy({ clientId: 'id', clientSecret: 's', itemId: 'item-ficticio', fetch: crearFetchPluggy(opPluggy).fetch }),
      cifrar,
      importarClave: importarClavePublica,
      clasificadorDe: (config) => crearClasificador(config),
      ...op,
    });

  const reloj = relojFalso('2026-11-03T12:00:00Z', 'UTC');
  const motor = await crearMotorMemoria({ persistir: false }).abrir();
  const repo = crearRepo(motor, crearBovedaInerte());
  const comandos = crearComandos(repo, reloj);
  await comandos.arrancar();
  await comandos.configurarIngresoNormal(200_000);
  reloj.fijar('2026-11-12T12:00:00Z');
  const banco = crearBanco(repo, comandos, reloj);
  const pasarela = crearPasarela({ repo, banco, reloj, fetch: fetchPwa });

  return {
    env, repo, comandos, banco, pasarela, reloj, cron,
    cortar: (v) => { cortarRed = v; },
    pluggy: (op) => { opPluggy = op; },
  };
}

test('emparejar: código erróneo no empareja; el correcto sí', async () => {
  const { pasarela } = await montar();
  assert.equal((await pasarela.emparejar(URL_PASARELA, 'otro')).codigo, 'CODIGO_INVALIDO');
  assert.equal(await pasarela.emparejada(), false);
  assert.equal((await pasarela.emparejar('http://inseguro.ejemplo', CODIGO)).codigo, 'URL_INVALIDA');
  assert.equal((await pasarela.emparejar(URL_PASARELA, CODIGO)).ok, true);
  assert.equal(await pasarela.emparejada(), true);
});

test('de punta a punta: lo que importa el cron llega al libro de FINC descifrado en el iPhone', async () => {
  const { pasarela, cron, comandos, banco, repo } = await montar();
  await pasarela.emparejar(URL_PASARELA, CODIGO);
  const r = await cron();
  assert.equal(r.resultado, 'IMPORTADO');

  const s = await pasarela.sincronizar();
  assert.equal(s.ok, true);
  assert.equal(s.recibidos, transaccionesCorriente().length + 1);

  const periodo = await comandos.periodoActual();
  assert.equal(periodo.id, '2026-11');
  // Mercado Ficticio (CNAE 4711) entra solo a Esenciales: R$87,35
  // mercado 87,35 + salidas sin regla a Esenciales (D21): Pix 45,90, débito 19,90, Pix 10, cuota 33,33
  assert.equal(periodo.totales.ESENCIALES, 19648);

  const res = await banco.resumen();
  assert.equal(res.emparejado, true);
  assert.ok(res.pendientes >= 1, 'el Pix a una persona y la compra con débito esperan tu decisión');
  assert.ok((await repo.estadoBanco()).ultimaSyncOk);
});

test('sincronizar dos veces no duplica nada', async () => {
  const { pasarela, cron, comandos } = await montar();
  await pasarela.emparejar(URL_PASARELA, CODIGO);
  await cron();
  await pasarela.sincronizar();
  const antes = await comandos.periodoActual();
  const s2 = await pasarela.sincronizar();
  assert.equal(s2.recibidos, 0);
  await cron({ forzar: true });
  await pasarela.sincronizar();
  assert.deepEqual((await comandos.periodoActual()).totales, antes.totales);
});

test('se corta la red: error registrado, y la siguiente vez continúa sin duplicar', async () => {
  const { pasarela, cron, comandos, repo, cortar } = await montar();
  await pasarela.emparejar(URL_PASARELA, CODIGO);
  await cron();
  cortar(true);
  const f = await pasarela.sincronizar();
  assert.equal(f.ok, false);
  assert.equal(f.codigo, 'SIN_RED');
  assert.equal((await repo.estadoBanco()).ultimoError.codigo, 'SIN_RED');
  cortar(false);
  const s = await pasarela.sincronizar();
  assert.equal(s.ok, true);
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, 19648);
  assert.equal((await repo.estadoBanco()).ultimoError, null);
});

test('aviso exacto (D12): con tu configuración, el servidor cuenta cuántos necesitan tu decisión', async () => {
  const { pasarela, env, cron } = await montar();
  await pasarela.emparejar(URL_PASARELA, CODIGO); // sube la configuración al emparejar
  const r = await cron();
  assert.ok(r.porDecidir >= 1);
  const c = await crearAlmacen(env.DB).conexion();
  assert.equal(c.ultimaImportacion.porDecidir, r.porDecidir);
  assert.equal(c.ultimaImportacion.nuevos, r.nuevos);
});

test('lo que el servidor cuenta coincide con lo que el iPhone pregunta (sin reglas núcleo de por medio)', async () => {
  const { pasarela, cron, banco } = await montar();
  await pasarela.emparejar(URL_PASARELA, CODIGO);
  const r = await cron();
  await pasarela.sincronizar();
  assert.equal((await banco.pendientes()).length, r.porDecidir);
});

test('consentimiento caducado: el estado llega a la app', async () => {
  const { pasarela, cron, repo, pluggy } = await montar();
  await pasarela.emparejar(URL_PASARELA, CODIGO);
  pluggy({ item: { status: 'LOGIN_ERROR', error: { code: 'USER_AUTHORIZATION_EXPIRED' } } });
  await cron();
  await pasarela.sincronizar();
  const c = (await repo.estadoBanco()).conexion;
  assert.equal(c.estado, 'REQUIERE_AUTORIZACION');
  assert.equal(c.errorCodigo, 'USER_AUTHORIZATION_EXPIRED');
});

test('revocar: la pasarela se vacía y el iPhone olvida la clave; el libro se conserva', async () => {
  const { pasarela, cron, comandos, env, repo } = await montar();
  await pasarela.emparejar(URL_PASARELA, CODIGO);
  await cron();
  await pasarela.sincronizar();
  const totales = (await comandos.periodoActual()).totales;
  assert.equal((await pasarela.revocar()).ok, true);
  assert.equal(await pasarela.emparejada(), false);
  assert.equal(await repo.dispositivoBanco(), null);
  assert.equal(env.DB.crudo.prepare('SELECT COUNT(*) AS n FROM movimientos').get().n, 0);
  assert.deepEqual((await comandos.periodoActual()).totales, totales);
});

test('reemparejar: se reimporta todo sin duplicar en el libro', async () => {
  const { pasarela, cron, comandos } = await montar();
  await pasarela.emparejar(URL_PASARELA, CODIGO);
  await cron();
  await pasarela.sincronizar();
  const antes = (await comandos.periodoActual()).totales;
  await pasarela.emparejar(URL_PASARELA, CODIGO);
  await cron({ forzar: true });
  await pasarela.sincronizar();
  assert.deepEqual((await comandos.periodoActual()).totales, antes);
});

test('la dirección de la pasarela se limpia al pegarla', async () => {
  const { normalizarUrl } = await import('../src/app/pasarela.js');
  const bien = 'https://finc-pasarela.ejemplo.workers.dev';
  assert.equal(normalizarUrl(bien), bien);
  assert.equal(normalizarUrl(`${bien}/`), bien);
  assert.equal(normalizarUrl(` ${bien}/estado \n`), bien);
  assert.equal(normalizarUrl('finc-pasarela.ejemplo.workers.dev'), bien);
  assert.equal(normalizarUrl('http://finc-pasarela.ejemplo.workers.dev'), null);
  assert.equal(normalizarUrl('claude/finc-nubank-integration-hpgcza'), null);
  assert.equal(normalizarUrl(''), null);
  assert.equal(normalizarUrl('http://localhost:8787'), 'http://localhost:8787');
});

test('saldo real: la pasarela lo guarda cifrado y el iPhone lo lee (cuenta y Caixinhas)', async () => {
  const { pasarela, cron, repo, banco, env } = await montar();
  await pasarela.emparejar(URL_PASARELA, CODIGO);
  await cron();
  const c = await crearAlmacen(env.DB).conexion();
  assert.ok(c.saldos.cuerpo.startsWith('v1.'));
  assert.ok(!JSON.stringify(c).includes('16228'), 'la pasarela no guarda cifras en claro');
  await pasarela.sincronizar();
  const s = (await banco.resumen()).saldos;
  assert.equal(s.cuentaCents, 16228);
  assert.equal(s.caixinhasCents, 164907);
  assert.equal(s.tarjetaCents, 0);
});
