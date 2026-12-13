/**
 * Avisos Web Push desde la pasarela (D12, Fase 7e).
 *
 * - Sin carga: el push no lleva datos. El iPhone, al recibirlo, pregunta a la
 *   pasarela (con su token) qué pasó y escribe el aviso él mismo. Nada de tu
 *   información viaja por el servicio de push de Apple.
 * - VAPID con WebCrypto (ES256). El par se genera la primera vez y se guarda en
 *   tu D1: no hay claves que crear ni copiar a mano.
 * - Qué avisar lo decide `decidirAvisos`, una función pura.
 */

import { aB64u, deB64u } from './cifrado.js';

const enc = new TextEncoder();
const CURVA = { name: 'ECDSA', namedCurve: 'P-256' };
const HORA_RESUMEN_UTC = 10; // 07:00 en São Paulo (sin horario de verano)
const DIA_MS = 86_400_000;

// --- VAPID ------------------------------------------------------------------

export async function obtenerVapid(almacen) {
  const guardado = await almacen.leerEstado('vapid');
  if (guardado?.privadaJwk && guardado?.publica) return guardado;
  const par = await crypto.subtle.generateKey(CURVA, true, ['sign', 'verify']);
  const privadaJwk = await crypto.subtle.exportKey('jwk', par.privateKey);
  const publica = aB64u(await crypto.subtle.exportKey('raw', par.publicKey));
  const vapid = { privadaJwk, publica };
  await almacen.escribirEstado('vapid', vapid);
  return vapid;
}

function b64uJson(obj) {
  return aB64u(enc.encode(JSON.stringify(obj)));
}

/** JWT ES256 para el servicio de push del endpoint. */
export async function firmarJwt({ aud, sub, privadaJwk, ahora = Date.now() }) {
  const cabecera = b64uJson({ typ: 'JWT', alg: 'ES256' });
  const cuerpo = b64uJson({ aud, exp: Math.floor(ahora / 1000) + 12 * 3600, sub });
  const clave = await crypto.subtle.importKey('jwk', privadaJwk, CURVA, false, ['sign']);
  const firma = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, clave, enc.encode(`${cabecera}.${cuerpo}`));
  return `${cabecera}.${cuerpo}.${aB64u(firma)}`;
}

/**
 * Envía un push vacío a una suscripción.
 * @returns {Promise<{ok: boolean, http: number|null, caducada: boolean}>}
 */
export async function enviarPush(suscripcion, vapid, { sub, fetch: f = globalThis.fetch, ahora = Date.now() } = {}) {
  const aud = new URL(suscripcion.endpoint).origin;
  const jwt = await firmarJwt({ aud, sub, privadaJwk: vapid.privadaJwk, ahora });
  let res;
  try {
    res = await f(suscripcion.endpoint, {
      method: 'POST',
      headers: { TTL: '86400', Urgency: 'normal', Authorization: `vapid t=${jwt}, k=${vapid.publica}`, 'Content-Length': '0' },
    });
  } catch {
    return { ok: false, http: null, caducada: false };
  }
  return { ok: res.status >= 200 && res.status < 300, http: res.status, caducada: res.status === 404 || res.status === 410 };
}

// --- qué avisar -------------------------------------------------------------

/**
 * Decide los avisos de este ciclo. Pura: recibe el estado y devuelve la lista
 * de avisos y el estado de seguimiento actualizado.
 *
 * @param {Object} p
 * @param {Object} p.conexion   estado de la conexión tras el ciclo
 * @param {Object} p.resultado  lo que devolvió ejecutarCiclo
 * @param {Object} p.seguimiento { acumDia, acumSemana, ultimos: { [tipo]: ts } }
 * @param {number} p.ahora
 */
export function decidirAvisos({ conexion = {}, resultado = {}, seguimiento = {}, ahora }) {
  const seg = {
    acumDia: { nuevos: 0, porDecidir: 0, ...(seguimiento.acumDia ?? {}) },
    acumSemana: { nuevos: 0, porDecidir: 0, ...(seguimiento.acumSemana ?? {}) },
    ultimos: { ...(seguimiento.ultimos ?? {}) },
    caducaAvisada: seguimiento.caducaAvisada ?? null,
  };
  const avisos = [];
  const hace = (tipo) => ahora - (seg.ultimos[tipo] ?? 0);
  const marcar = (aviso) => {
    avisos.push(aviso);
    seg.ultimos[aviso.tipo] = ahora;
  };

  // 1 · movimientos que necesitan tu decisión
  if (resultado.resultado === 'IMPORTADO' && resultado.nuevos > 0) {
    const porDecidir = resultado.porDecidir ?? null;
    seg.acumDia.nuevos += resultado.nuevos;
    seg.acumSemana.nuevos += resultado.nuevos;
    seg.acumDia.porDecidir += porDecidir ?? 0;
    seg.acumSemana.porDecidir += porDecidir ?? 0;
    if (porDecidir === null || porDecidir > 0) {
      marcar({ tipo: 'POR_CLASIFICAR', nuevos: resultado.nuevos, porDecidir });
    }
  }

  // 2 · autorización caducada, o a punto
  if (conexion.estado === 'REQUIERE_AUTORIZACION' && hace('REAUTORIZAR') >= DIA_MS) {
    marcar({ tipo: 'REAUTORIZAR', errorCodigo: conexion.errorCodigo ?? null });
  } else if (conexion.consentimientoCaduca) {
    // Los avisos 30/7/1 son de UNA fecha de caducidad: si renuevas el
    // consentimiento (fecha nueva), se vuelven a poder dar.
    if (seg.caducaAvisada && seg.caducaAvisada !== conexion.consentimientoCaduca) {
      for (const u of [1, 7, 30]) delete seg.ultimos[`CADUCA_${u}`];
    }
    seg.caducaAvisada = conexion.consentimientoCaduca;
    const dias = Math.ceil((Date.parse(conexion.consentimientoCaduca) - ahora) / DIA_MS);
    const umbrales = [1, 7, 30];
    const umbral = umbrales.find((u) => dias >= 0 && dias <= u);
    if (umbral && !seg.ultimos[`CADUCA_${umbral}`]) {
      marcar({ tipo: `CADUCA_${umbral}`, dias });
      // Avisar a 7 días deja sin sentido el aviso de 30: se dan por hechos.
      for (const u of umbrales) if (u > umbral) seg.ultimos[`CADUCA_${u}`] ??= ahora;
    }
  }

  // 3 · la integración lleva más de un día sin funcionar
  const sinExito = ahora - (conexion.ultimaSyncOk ?? ahora);
  if (conexion.errorCodigo && conexion.estado !== 'REQUIERE_AUTORIZACION' && sinExito > 26 * 3600_000 && hace('FALLA') >= DIA_MS) {
    marcar({ tipo: 'FALLA', errorCodigo: conexion.errorCodigo });
  }

  // 4 · resumen diario a las 07:00 de São Paulo, semanal los lunes
  const fecha = new Date(ahora);
  if (fecha.getUTCHours() === HORA_RESUMEN_UTC && hace('RESUMEN_DIARIO') > 20 * 3600_000) {
    if (seg.acumDia.nuevos > 0) marcar({ tipo: 'RESUMEN_DIARIO', ...seg.acumDia });
    else seg.ultimos.RESUMEN_DIARIO = ahora;
    seg.acumDia = { nuevos: 0, porDecidir: 0 };
    if (fecha.getUTCDay() === 1 && hace('RESUMEN_SEMANAL') > 6 * DIA_MS) {
      if (seg.acumSemana.nuevos > 0) marcar({ tipo: 'RESUMEN_SEMANAL', ...seg.acumSemana });
      else seg.ultimos.RESUMEN_SEMANAL = ahora;
      seg.acumSemana = { nuevos: 0, porDecidir: 0 };
    }
  }

  return { avisos, seguimiento: seg };
}

/**
 * Envía los avisos a todas las suscripciones y deja el último en la conexión
 * (es lo que lee el iPhone al recibir el push). Quita las caducadas.
 */
export async function avisar({ almacen, avisos, sub, fetch: f, ahora = Date.now() }) {
  if (!avisos.length) return { enviados: 0 };
  const suscripciones = (await almacen.leerEstado('suscripciones')) ?? [];
  if (!suscripciones.length) return { enviados: 0 };
  const vapid = await obtenerVapid(almacen);
  // Un solo push por ciclo: el más importante. El iPhone lee el detalle.
  const orden = ['REAUTORIZAR', 'FALLA', 'POR_CLASIFICAR', 'CADUCA_1', 'CADUCA_7', 'CADUCA_30', 'RESUMEN_SEMANAL', 'RESUMEN_DIARIO'];
  const principal = [...avisos].sort((a, b) => orden.indexOf(a.tipo) - orden.indexOf(b.tipo))[0];
  await almacen.guardarConexion({ ultimoAviso: { ...principal, ts: ahora } });

  let enviados = 0;
  const vivas = [];
  for (const s of suscripciones) {
    const r = await enviarPush(s, vapid, { sub, fetch: f, ahora });
    if (r.ok) enviados += 1;
    if (!r.caducada) vivas.push(s);
  }
  if (vivas.length !== suscripciones.length) await almacen.escribirEstado('suscripciones', vivas);
  await almacen.anotar('PUSH', principal.tipo, enviados, ahora);
  return { enviados, principal };
}

export { deB64u };
