/**
 * Acceso a la pasarela: un solo dispositivo, un token, un origen.
 *
 * - Emparejar exige el CODIGO_EMPAREJAR (secreto del Worker, que eliges tú) y
 *   devuelve un token aleatorio de 256 bits. En D1 solo queda su hash.
 * - Toda ruta con datos exige `Authorization: Bearer <token>`.
 * - CORS solo para el origen de la PWA.
 */

import { sha256Hex } from './proveedor.js';
import { aB64u } from './cifrado.js';

export const LONGITUD_MINIMA_CODIGO = 24;

/** Comparación en tiempo constante entre dos cadenas hex de igual longitud. */
export function igualesSeguro(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function nuevoToken() {
  return aB64u(crypto.getRandomValues(new Uint8Array(32)));
}

/** Espacios al borde fuera y misma forma Unicode: lo que el teclado del iPhone no deja ver. */
export function limpiarCodigo(texto) {
  return String(texto ?? '').normalize('NFC').trim();
}

export async function codigoValido(recibido, esperado) {
  const e = limpiarCodigo(esperado);
  if (e.length < LONGITUD_MINIMA_CODIGO) return false;
  return igualesSeguro(await sha256Hex(limpiarCodigo(recibido)), await sha256Hex(e));
}

export async function tokenValido(peticion, dispositivo) {
  if (!dispositivo?.tokenHash) return false;
  const cabecera = peticion.headers.get('Authorization') ?? '';
  const m = /^Bearer\s+(\S+)$/.exec(cabecera);
  if (!m) return false;
  return igualesSeguro(await sha256Hex(m[1]), dispositivo.tokenHash);
}

export function cabecerasCors(peticion, origenPermitido) {
  const origen = peticion.headers.get('Origin');
  const h = {
    Vary: 'Origin',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (origen && origenPermitido && origen === origenPermitido) {
    h['Access-Control-Allow-Origin'] = origen;
    h['Access-Control-Allow-Headers'] = 'Authorization, Content-Type';
    h['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    h['Access-Control-Max-Age'] = '600';
  }
  return h;
}
