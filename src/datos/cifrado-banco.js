/**
 * Cifrado para el dispositivo (ECIES con WebCrypto, sin dependencias).
 *
 * Cada movimiento se cifra con una clave efímera ECDH P-256 contra la clave
 * pública del iPhone: HKDF-SHA-256 deriva una clave AES-GCM de 256 bits. La
 * clave privada se genera en el teléfono como no exportable y nunca sale de él,
 * así que quien lea D1 solo ve texto cifrado.
 *
 * El id externo va como dato autenticado (AAD): un cuerpo no puede moverse a
 * la fila de otro movimiento sin que el descifrado falle.
 *
 * Formato: `v1.<clave efímera>.<iv>.<texto cifrado>`, cada parte en base64url.
 * Funciona igual en el Worker, en Node (tests) y en Safari (la PWA descifra con
 * `descifrar`).
 */

const enc = new TextEncoder();
const dec = new TextDecoder();
const INFO = enc.encode('finc/banco/v1');
const CURVA = { name: 'ECDH', namedCurve: 'P-256' };

function aB64u(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function deB64u(texto) {
  const s = atob(texto.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return bytes;
}

async function claveAes(privada, publica, sal, usos) {
  const secreto = await crypto.subtle.deriveBits({ name: 'ECDH', public: publica }, privada, 256);
  const base = await crypto.subtle.importKey('raw', secreto, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: sal, info: INFO }, base, { name: 'AES-GCM', length: 256 }, false, usos);
}

/** Importa la clave pública del dispositivo (JWK, como la manda la PWA al emparejar). */
export async function importarClavePublica(jwk) {
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y || jwk.d) {
    throw new Error('CLAVE_PUBLICA_INVALIDA');
  }
  const { kty, crv, x, y } = jwk;
  return crypto.subtle.importKey('jwk', { kty, crv, x, y, ext: true }, CURVA, true, []);
}

/** Genera el par del dispositivo. En la PWA: `extraible = false`. */
export async function generarParDispositivo({ extraible = false } = {}) {
  const par = await crypto.subtle.generateKey(CURVA, extraible, ['deriveBits']);
  const publicaJwk = await crypto.subtle.exportKey('jwk', par.publicKey);
  return { privada: par.privateKey, publica: par.publicKey, publicaJwk };
}

/**
 * @param {string} texto  normalmente JSON del movimiento
 * @param {CryptoKey} clavePublica  del dispositivo
 * @param {string} aad  id externo
 */
export async function cifrar(texto, clavePublica, aad) {
  const efimera = await crypto.subtle.generateKey(CURVA, true, ['deriveBits']);
  const epk = new Uint8Array(await crypto.subtle.exportKey('raw', efimera.publicKey));
  const aes = await claveAes(efimera.privateKey, clavePublica, epk, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, aes, enc.encode(texto));
  return `v1.${aB64u(epk)}.${aB64u(iv)}.${aB64u(ct)}`;
}

/** Lo usa la PWA con su clave privada. Lanza si el texto fue alterado o no es suyo. */
export async function descifrar(sobre, clavePrivada, aad) {
  const [version, epkB64, ivB64, ctB64] = String(sobre).split('.');
  if (version !== 'v1' || !epkB64 || !ivB64 || !ctB64) throw new Error('SOBRE_INVALIDO');
  const epk = deB64u(epkB64);
  const publicaEfimera = await crypto.subtle.importKey('raw', epk, CURVA, false, []);
  const aes = await claveAes(clavePrivada, publicaEfimera, epk, ['decrypt']);
  const claro = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: deB64u(ivB64), additionalData: enc.encode(aad) }, aes, deB64u(ctB64));
  return dec.decode(claro);
}

export { aB64u, deB64u };
