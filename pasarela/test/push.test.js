/**
 * Avisos push (Fase 7e): firma VAPID, envío, qué avisar y cron completo.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { crearD1 } from './apoyo/d1.js';
import { crearFetchPluggy } from './apoyo/pluggy-falso.js';
import { crearAlmacen } from '../src/almacen.js';
import { crearProveedorPluggy } from '../src/adaptadores/pluggy.js';
import { obtenerVapid, firmarJwt, enviarPush, decidirAvisos } from '../src/push.js';
import { atender, cronHorario } from '../src/index.js';
import { generarParDispositivo, deB64u } from '../src/cifrado.js';

const H = 3600_000;
const LUNES_07_SP = Date.parse('2026-12-14T10:00:00Z'); // lunes, 07:00 en São Paulo
const MARTES_15 = Date.parse('2026-12-15T18:00:00Z');
const DIA = 86_400_000;

test('VAPID: se genera una vez y se reutiliza', async () => {
  const almacen = crearAlmacen(crearD1());
  const a = await obtenerVapid(almacen);
  const b = await obtenerVapid(almacen);
  assert.equal(a.publica, b.publica);
  assert.equal(deB64u(a.publica).length, 65); // punto P-256 sin comprimir
});

test('el JWT ES256 se verifica con la clave pública', async () => {
  const vapid = await obtenerVapid(crearAlmacen(crearD1()));
  const jwt = await firmarJwt({ aud: 'https://web.push.apple.com', sub: 'https://finc.ejemplo', privadaJwk: vapid.privadaJwk, ahora: MARTES_15 });
  const [cab, cuerpo, firma] = jwt.split('.');
  const claims = JSON.parse(new TextDecoder().decode(deB64u(cuerpo)));
  assert.equal(claims.aud, 'https://web.push.apple.com');
  assert.equal(claims.exp, MARTES_15 / 1000 + 12 * 3600);
  const pub = await crypto.subtle.importKey('raw', deB64u(vapid.publica), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, deB64u(firma), new TextEncoder().encode(`${cab}.${cuerpo}`));
  assert.equal(ok, true);
});

test('enviarPush: vacío, con VAPID; 410 = suscripción caducada', async () => {
  const vapid = await obtenerVapid(crearAlmacen(crearD1()));
  let visto;
  const f = async (url, init) => {
    visto = { url, init };
    return new Response(null, { status: 410 });
  };
  const r = await enviarPush({ endpoint: 'https://web.push.apple.com/abc' }, vapid, { sub: 'https://finc.ejemplo', fetch: f });
  assert.equal(r.caducada, true);
  assert.match(visto.init.headers.Authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);
  assert.equal(visto.init.headers['Content-Length'], '0');
  assert.equal(visto.init.body, undefined);
});

// --- qué avisar -------------------------------------------------------------

test('avisa cuando hay movimientos que necesitan tu decisión, no cuando todo cuadra', () => {
  const con = decidirAvisos({ resultado: { resultado: 'IMPORTADO', nuevos: 5, porDecidir: 3 }, ahora: MARTES_15 });
  assert.deepEqual(con.avisos, [{ tipo: 'POR_CLASIFICAR', nuevos: 5, porDecidir: 3 }]);
  const sin = decidirAvisos({ resultado: { resultado: 'IMPORTADO', nuevos: 5, porDecidir: 0 }, ahora: MARTES_15 });
  assert.deepEqual(sin.avisos, []);
  assert.equal(sin.seguimiento.acumDia.nuevos, 5);
});

test('autorización caducada: un aviso al día, no cada hora', () => {
  const conexion = { estado: 'REQUIERE_AUTORIZACION', errorCodigo: 'USER_AUTHORIZATION_EXPIRED' };
  const a = decidirAvisos({ conexion, ahora: MARTES_15 });
  assert.equal(a.avisos[0].tipo, 'REAUTORIZAR');
  const b = decidirAvisos({ conexion, seguimiento: a.seguimiento, ahora: MARTES_15 + H });
  assert.deepEqual(b.avisos, []);
  const c = decidirAvisos({ conexion, seguimiento: a.seguimiento, ahora: MARTES_15 + 25 * H });
  assert.equal(c.avisos[0].tipo, 'REAUTORIZAR');
});

test('consentimiento a punto de caducar: avisa a 30, 7 y 1 día, una vez cada uno', () => {
  const caduca = new Date(MARTES_15 + 6.5 * 24 * H).toISOString();
  const a = decidirAvisos({ conexion: { estado: 'ACTIVA', consentimientoCaduca: caduca }, ahora: MARTES_15 });
  assert.equal(a.avisos[0].tipo, 'CADUCA_7');
  const b = decidirAvisos({ conexion: { estado: 'ACTIVA', consentimientoCaduca: caduca }, seguimiento: a.seguimiento, ahora: MARTES_15 + H });
  assert.deepEqual(b.avisos, []);
});

test('integración caída más de un día: aviso de fallo', () => {
  const conexion = { estado: 'ACTIVA', errorCodigo: 'AUTH_401', ultimaSyncOk: MARTES_15 - 27 * H };
  assert.equal(decidirAvisos({ conexion, ahora: MARTES_15 }).avisos[0].tipo, 'FALLA');
  assert.deepEqual(decidirAvisos({ conexion: { ...conexion, ultimaSyncOk: MARTES_15 - 2 * H }, ahora: MARTES_15 }).avisos, []);
});

test('resumen diario a las 07:00 de São Paulo y semanal el lunes, con lo acumulado', () => {
  const seguimiento = { acumDia: { nuevos: 8, porDecidir: 2 }, acumSemana: { nuevos: 40, porDecidir: 5 } };
  const r = decidirAvisos({ seguimiento, ahora: LUNES_07_SP });
  assert.deepEqual(r.avisos.map((a) => a.tipo), ['RESUMEN_DIARIO', 'RESUMEN_SEMANAL']);
  assert.deepEqual(r.seguimiento.acumDia, { nuevos: 0, porDecidir: 0 });
  // misma mañana, una hora después: nada
  assert.deepEqual(decidirAvisos({ seguimiento: r.seguimiento, ahora: LUNES_07_SP + 5 * 60_000 }).avisos, []);
});

// --- cron completo ---------------------------------------------------------

test('cron: importa, cuenta lo que necesita decisión y envía un push; el iPhone lee el detalle en /estado', async () => {
  const env = { DB: crearD1(), ORIGEN_PWA: 'https://finc.ejemplo', CODIGO_EMPAREJAR: 'codigo-de-emparejar-ficticio-largo' };
  const par = await generarParDispositivo();
  const pedir = (metodo, ruta, cuerpo, token) =>
    atender(new Request(`https://pasarela.ejemplo${ruta}`, { method: metodo, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: cuerpo ? JSON.stringify(cuerpo) : undefined }), env);

  const { token } = await (await pedir('POST', '/emparejar', { codigo: env.CODIGO_EMPAREJAR, clavePublica: par.publicaJwk })).json();
  await pedir('POST', '/config', { config: { salidasSinReglaAEsenciales: false } }, token);
  const { clave } = await (await pedir('GET', '/push/clave', null, token)).json();
  assert.ok(clave.length > 80);
  await pedir('POST', '/push/suscribir', { suscripcion: { endpoint: 'https://web.push.apple.com/sub-ficticia', keys: { p256dh: 'x', auth: 'y' } } }, token);

  const empujados = [];
  const fetchPush = async (url) => {
    empujados.push(url);
    return new Response(null, { status: 201 });
  };
  const proveedor = crearProveedorPluggy({ clientId: 'id', clientSecret: 's', itemId: 'item-ficticio', fetch: crearFetchPluggy().fetch });
  const r = await cronHorario(env, { ahora: MARTES_15, fetch: fetchPush, proveedor });

  assert.equal(r.ciclo.resultado, 'IMPORTADO');
  assert.ok(r.ciclo.porDecidir > 0);
  assert.equal(r.enviados, 1);
  assert.deepEqual(empujados, ['https://web.push.apple.com/sub-ficticia']);

  const estado = await (await pedir('GET', '/estado', null, token)).json();
  assert.equal(estado.ultimoAviso.tipo, 'POR_CLASIFICAR');
  assert.equal(estado.ultimoAviso.porDecidir, r.ciclo.porDecidir);
});

test('suscripción con endpoint que no es https: rechazada', async () => {
  const env = { DB: crearD1(), ORIGEN_PWA: 'https://finc.ejemplo', CODIGO_EMPAREJAR: 'codigo-de-emparejar-ficticio-largo' };
  const par = await generarParDispositivo();
  const r = await atender(new Request('https://p.ejemplo/emparejar', { method: 'POST', body: JSON.stringify({ codigo: env.CODIGO_EMPAREJAR, clavePublica: par.publicaJwk }) }), env);
  const { token } = await r.json();
  const s = await atender(new Request('https://p.ejemplo/push/suscribir', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ suscripcion: { endpoint: 'http://malo' } }) }), env);
  assert.equal(s.status, 400);
});

test('caducidad: tras renovar el consentimiento (fecha nueva), los avisos 30/7/1 vuelven a darse', () => {
  const caduca1 = new Date(MARTES_15 + 5 * DIA).toISOString();
  const a = decidirAvisos({ conexion: { estado: 'ACTIVA', consentimientoCaduca: caduca1, ultimaSyncOk: MARTES_15 }, ahora: MARTES_15 });
  assert.equal(a.avisos[0].tipo, 'CADUCA_7');
  // Se renueva: nueva caducidad, y un año después faltan 5 días otra vez.
  const luego = MARTES_15 + 365 * DIA;
  const caduca2 = new Date(luego + 5 * DIA).toISOString();
  const b = decidirAvisos({ conexion: { estado: 'ACTIVA', consentimientoCaduca: caduca2, ultimaSyncOk: luego }, seguimiento: a.seguimiento, ahora: luego });
  assert.equal(b.avisos[0]?.tipo, 'CADUCA_7');
});
