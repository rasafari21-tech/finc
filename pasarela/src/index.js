/**
 * Pasarela FINC: Cloudflare Worker.
 *
 * Rutas (docs/banco/DISEÑO.md §3.2):
 *   POST /emparejar     { codigo, clavePublica }  → { token }
 *   GET  /estado        estado de la conexión, sin importes
 *   GET  /sync?desde=N  movimientos cifrados con seq > N
 *   POST /sincronizar   importar ahora (relee Pluggy; no fuerza al banco)
 *   POST /revocar       vacía D1 y desempareja
 * Cron horario: ejecutarCiclo.
 */

import { crearAlmacen } from './almacen.js';
import { crearProveedorPluggy } from './adaptadores/pluggy.js';
import { cifrar, importarClavePublica } from './cifrado.js';
import { ejecutarCiclo } from './sincronizar.js';
import { codigoValido, tokenValido, nuevoToken, cabecerasCors, limpiarCodigo, LONGITUD_MINIMA_CODIGO } from './acceso.js';
import { sha256Hex } from './proveedor.js';
import { crearClasificador } from '../../src/dominio/banco/clasificar.js';
import { obtenerVapid, decidirAvisos, avisar, enviarPush } from './push.js';

const LIMITE_SYNC = 200;
const MARGEN_CODIGO_MS = 15 * 60_000;
const LIMITE_SYNC_MAX = 500;

function proveedorDe(env) {
  return crearProveedorPluggy({
    clientId: env.PLUGGY_CLIENT_ID,
    clientSecret: env.PLUGGY_CLIENT_SECRET,
    itemId: env.PLUGGY_ITEM_ID,
  });
}

function ciclo(env, opciones = {}) {
  return ejecutarCiclo({
    almacen: crearAlmacen(env.DB),
    proveedor: opciones.proveedor ?? proveedorDe(env),
    cifrar,
    importarClave: importarClavePublica,
    clasificadorDe: (config) => crearClasificador(config),
    ...opciones,
  });
}

/** Tamaño máximo de la configuración que sube la PWA (D12). */
const MAX_CONFIG = 64 * 1024;

function json(datos, estado, cors) {
  return new Response(JSON.stringify(datos), {
    status: estado,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors },
  });
}

export async function atender(peticion, env) {
  const url = new URL(peticion.url);
  const cors = cabecerasCors(peticion, env.ORIGEN_PWA);
  const responder = (datos, estado = 200) => json(datos, estado, cors);

  if (peticion.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

  const almacen = crearAlmacen(env.DB);
  const ruta = `${peticion.method} ${url.pathname}`;

  // Salud: sin token y sin datos. Solo si funciona y cuándo importó por
  // última vez, para diagnosticar sin la clave del iPhone. Nunca importes,
  // descripciones ni cuántos movimientos hay.
  if (ruta === 'GET /salud') {
    const c = await almacen.conexion();
    return responder({
      emparejado: Boolean(await almacen.dispositivo()),
      tieneMovimientos: (await almacen.contar()) > 0,
      estado: c.estado ?? null,
      ultimaSyncOk: c.ultimaSyncOk ?? null,
      ultimoIntento: c.ultimoIntento ?? null,
      ultimoRefreshNubank: c.ultimoRefresco ?? null,
      errorCodigo: c.errorCodigo ?? null,
      errorDetalle: c.errorDetalle ?? null,
    });
  }

  if (ruta === 'POST /emparejar') {
    const cuerpo = await peticion.json().catch(() => null);
    // Distinguir «no hay código configurado» de «no coincide»: solo dice si
    // el secreto existe y es válido, nunca nada de su contenido.
    if (String(env.CODIGO_EMPAREJAR ?? '').trim().length < LONGITUD_MINIMA_CODIGO) {
      await almacen.anotar('EMPAREJAR', 'SIN_CODIGO_CONFIGURADO');
      return responder({ error: 'PASARELA_SIN_CODIGO' }, 503);
    }
    if (!(await codigoValido(cuerpo?.codigo, env.CODIGO_EMPAREJAR))) {
      await almacen.anotar('EMPAREJAR', 'CODIGO_INVALIDO');
      return responder({ error: 'CODIGO_INVALIDO' }, 403);
    }
    try {
      await importarClavePublica(cuerpo?.clavePublica);
    } catch {
      return responder({ error: 'CLAVE_PUBLICA_INVALIDA' }, 400);
    }
    // Código de un solo uso: tras emparejar con él, solo vale 15 minutos más
    // (por si el primer intento se corta). Para otro iPhone hace falta un
    // código nuevo y volver a desplegar. Sobrevive a /revocar.
    const huellaCodigo = await sha256Hex(limpiarCodigo(cuerpo.codigo));
    const usados = (await almacen.leerEstado('codigosUsados')) ?? {};
    const primerUso = usados[huellaCodigo];
    if (primerUso && Date.now() - primerUso > MARGEN_CODIGO_MS) {
      await almacen.anotar('EMPAREJAR', 'CODIGO_YA_USADO');
      return responder({ error: 'CODIGO_YA_USADO' }, 403);
    }
    const token = nuevoToken();
    const { kty, crv, x, y } = cuerpo.clavePublica;
    await almacen.emparejar({ tokenHash: await sha256Hex(token), clavePublica: { kty, crv, x, y }, emparejadoEn: Date.now() });
    if (!primerUso) await almacen.escribirEstado('codigosUsados', { ...usados, [huellaCodigo]: Date.now() });
    await almacen.anotar('EMPAREJAR', 'OK');
    return responder({ token });
  }

  // A partir de aquí, todo exige el token del dispositivo.
  const dispositivo = await almacen.dispositivo();
  if (!(await tokenValido(peticion, dispositivo))) return responder({ error: 'NO_AUTORIZADO' }, 401);

  if (ruta === 'GET /estado') {
    const c = await almacen.conexion();
    return responder({
      emparejado: true,
      proveedor: 'pluggy',
      estado: c.estado ?? null,
      ultimaSyncOk: c.ultimaSyncOk ?? null,
      ultimoIntento: c.ultimoIntento ?? null,
      ultimoRefresco: c.ultimoRefresco ?? null,
      proximoRefresco: c.proximoRefresco ?? null,
      consentimientoCaduca: c.consentimientoCaduca ?? null,
      errorCodigo: c.errorCodigo ?? null,
      ultimaImportacion: c.ultimaImportacion ?? null,
      ultimoAviso: c.ultimoAviso ?? null,
      saldos: c.saldos ?? null, // cifrado para el dispositivo
      movimientos: await almacen.contar(),
      cursorMaximo: await almacen.seqActual(),
    });
  }

  if (ruta === 'GET /sync') {
    const desde = Math.max(0, Number.parseInt(url.searchParams.get('desde') ?? '0', 10) || 0);
    const pedido = Number.parseInt(url.searchParams.get('limite') ?? '', 10);
    const limite = Math.min(LIMITE_SYNC_MAX, pedido > 0 ? pedido : LIMITE_SYNC);
    return responder(await almacen.desde(desde, limite));
  }

  if (ruta === 'POST /config') {
    // D12: reglas, cuentas propias, nómina y Caixinha. Sin importes. Sirve
    // para que el aviso diga cuántos movimientos necesitan tu clasificación.
    const texto = await peticion.text();
    if (texto.length > MAX_CONFIG) return responder({ error: 'CONFIG_DEMASIADO_GRANDE' }, 413);
    let config;
    try {
      config = JSON.parse(texto)?.config;
    } catch {
      return responder({ error: 'JSON_INVALIDO' }, 400);
    }
    if (!config || typeof config !== 'object') return responder({ error: 'SIN_CONFIG' }, 400);
    await almacen.guardarConfigBanco(config);
    return responder({ guardada: true });
  }

  if (ruta === 'GET /push/clave') {
    return responder({ clave: (await obtenerVapid(almacen)).publica });
  }

  if (ruta === 'POST /push/suscribir') {
    const s = (await peticion.json().catch(() => null))?.suscripcion;
    if (!s?.endpoint || !/^https:\/\//.test(s.endpoint)) return responder({ error: 'SUSCRIPCION_INVALIDA' }, 400);
    const lista = ((await almacen.leerEstado('suscripciones')) ?? []).filter((x) => x.endpoint !== s.endpoint);
    lista.push({ endpoint: s.endpoint, keys: s.keys ?? null, alta: Date.now() });
    await almacen.escribirEstado('suscripciones', lista.slice(-5));
    return responder({ suscrito: true });
  }

  if (ruta === 'POST /push/probar') {
    const lista = (await almacen.leerEstado('suscripciones')) ?? [];
    if (!lista.length) return responder({ error: 'SIN_SUSCRIPCION' }, 409);
    await almacen.guardarConexion({ ultimoAviso: { tipo: 'PRUEBA', ts: Date.now() } });
    const vapid = await obtenerVapid(almacen);
    const r = await enviarPush(lista[lista.length - 1], vapid, { sub: env.ORIGEN_PWA });
    return responder({ enviado: r.ok, http: r.http });
  }

  if (ruta === 'POST /sincronizar') {
    return responder(await ciclo(env, { forzar: true }));
  }

  if (ruta === 'POST /revocar') {
    await almacen.vaciar();
    await almacen.anotar('REVOCAR', 'OK');
    return responder({ revocado: true });
  }

  return responder({ error: 'NO_ENCONTRADO' }, 404);
}

export default {
  async fetch(peticion, env) {
    try {
      return await atender(peticion, env);
    } catch (e) {
      // Sin volcar el error: podría arrastrar datos de la petición.
      console.error('pasarela:', e?.codigo ?? e?.name ?? 'ERROR');
      return json({ error: 'ERROR_INTERNO' }, 500, cabecerasCors(peticion, env.ORIGEN_PWA));
    }
  },

  async scheduled(_evento, env, ctx) {
    ctx.waitUntil(cronHorario(env));
  },
};

/** Cron: ciclo de importación y, después, avisos (D12). */
export async function cronHorario(env, { ahora = Date.now(), fetch: f, proveedor } = {}) {
  try {
    const r = await ciclo(env, { ahora, ...(proveedor ? { proveedor } : {}) });
    const almacen = crearAlmacen(env.DB);
    const conexion = await almacen.conexion();
    const { avisos, seguimiento } = decidirAvisos({ conexion, resultado: r, seguimiento: (await almacen.leerEstado('seguimientoAvisos')) ?? {}, ahora });
    await almacen.escribirEstado('seguimientoAvisos', seguimiento);
    const enviado = await avisar({ almacen, avisos, sub: env.ORIGEN_PWA, fetch: f, ahora });
    console.log('ciclo:', r.resultado, r.errorCodigo ?? '', '| avisos:', avisos.map((a) => a.tipo).join(',') || '-', enviado.enviados ?? 0);
    return { ciclo: r, avisos, enviados: enviado.enviados ?? 0 };
  } catch (e) {
    console.error('ciclo:', e?.codigo ?? e?.name ?? 'ERROR');
    return { error: e?.codigo ?? 'ERROR' };
  }
}

