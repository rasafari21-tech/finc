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

/**
 * Forma comparable del código de emparejar: neutraliza lo que el teclado del
 * iPhone cambia sin que se vea. Mayúsculas (la primera letra en mayúscula
 * automática), cualquier espacio, guiones y comillas «tipográficos» y el punto
 * que añade la doble pulsación de espacio. Letras, números y su orden siguen
 * teniendo que coincidir; con 24+ caracteres y un solo uso sigue siendo seguro.
 */
export function limpiarCodigo(texto) {
  return String(texto ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u2018\u2019\u201a\u201b\u00b4`]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f\u00ab\u00bb]/g, '"')
    .replace(/\.\s/g, ' ')
    .replace(/\s+/g, '')
    .replace(/\.$/, '');
}

export async function codigoValido(recibido, esperado) {
  // La longitud mínima se mide como lo guardaste (el despliegue ya la exige),
  // no tras quitar espacios: una frase con palabras no debe quedar por debajo.
  if (String(esperado ?? '').trim().length < LONGITUD_MINIMA_CODIGO) return false;
  const e = limpiarCodigo(esperado);
  if (!e) return false;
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
