/**
 * Contrato del proveedor bancario.
 *
 * La pasarela no sabe qué es Pluggy: habla con un objeto que cumple esto. Para
 * cambiar de proveedor se escribe otro adaptador en `adaptadores/` y nada más.
 *
 * @typedef {Object} EstadoConexion
 * @property {'ACTIVA'|'ACTUALIZANDO'|'REQUIERE_AUTORIZACION'|'ERROR'} estado
 * @property {string|null} ultimoRefresco      ISO: cuándo trajo datos del banco por última vez
 * @property {string|null} proximoRefresco     ISO: cuándo prevé el siguiente
 * @property {string|null} consentimientoCaduca ISO
 * @property {string|null} errorCodigo         código del proveedor, nunca un mensaje libre
 *
 * @typedef {Object} Proveedor
 * @property {string} nombre
 * @property {() => Promise<EstadoConexion>} estadoConexion  barato: no descarga movimientos
 * @property {() => Promise<Object[]>} movimientos           MovimientoBancario[] de todas las cuentas
 */

export const ESTADOS_CONEXION = ['ACTIVA', 'ACTUALIZANDO', 'REQUIERE_AUTORIZACION', 'ERROR'];

/** Error de proveedor con un código estable, sin cuerpos de respuesta ni secretos. */
export class ErrorProveedor extends Error {
  constructor(codigo, detalle = null) {
    super(codigo);
    this.name = 'ErrorProveedor';
    this.codigo = codigo;
    this.detalle = detalle;
  }
}

const SENTIDOS = ['debito', 'credito'];
const TIPOS_CUENTA = ['corriente', 'tarjeta'];
const ESTADOS_MOV = ['pendiente', 'confirmado'];
const METODOS = ['pix', 'ted', 'tarjeta', 'boleto', 'inversion', 'otro', null];

/**
 * Comprueba que un movimiento cumple el contrato neutro (docs/banco/DISEÑO.md §2).
 * Devuelve la lista de problemas; vacía si es válido. Un movimiento inválido no
 * se guarda: mejor que falte uno que entre uno mal formado.
 */
export function validarMovimiento(m) {
  const errores = [];
  if (!m || typeof m !== 'object') return ['NO_ES_OBJETO'];
  if (typeof m.idExterno !== 'string' || !m.idExterno.includes(':')) errores.push('idExterno');
  if (typeof m.proveedor !== 'string' || !m.proveedor) errores.push('proveedor');
  if (typeof m.cuentaId !== 'string' || !m.cuentaId) errores.push('cuentaId');
  if (!TIPOS_CUENTA.includes(m.tipoCuenta)) errores.push('tipoCuenta');
  if (!SENTIDOS.includes(m.sentido)) errores.push('sentido');
  if (!Number.isSafeInteger(m.importeCents) || m.importeCents < 0) errores.push('importeCents');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(m.localDate ?? '')) errores.push('localDate');
  if (!ESTADOS_MOV.includes(m.estado)) errores.push('estado');
  if (typeof m.descripcion !== 'string') errores.push('descripcion');
  if (!METODOS.includes(m.metodo ?? null)) errores.push('metodo');
  if (typeof m.huella !== 'string' || m.huella.length !== 64) errores.push('huella');
  return errores;
}

// --- utilidades compartidas ------------------------------------------------

const enc = new TextEncoder();

export async function sha256Hex(texto) {
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(texto));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** JSON con claves ordenadas: la misma información da siempre la misma firma. */
export function jsonCanonico(valor) {
  if (Array.isArray(valor)) return `[${valor.map(jsonCanonico).join(',')}]`;
  if (valor && typeof valor === 'object') {
    return `{${Object.keys(valor)
      .sort()
      .filter((k) => valor[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${jsonCanonico(valor[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(valor ?? null);
}

/** Descripción comparable: sin tildes, mayúsculas ni espacios repetidos. */
export function normalizarTexto(texto) {
  return String(texto ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Huella de §2: reconoce un movimiento que el banco reemitió con id nuevo. */
export function huellaDe({ cuentaId, importeCents, localDate, descripcion }) {
  return sha256Hex([cuentaId, importeCents, localDate, normalizarTexto(descripcion)].join('|'));
}
