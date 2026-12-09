/**
 * Configuración bancaria del usuario: lo que es suyo y sus reglas.
 *
 * Todo lo que aquí se guarda lo escribe el usuario en Ajustes y vive en su
 * iPhone (almacén `settings`). Nada se deduce ni se aprende: si un documento no
 * está en la lista, el motor no lo trata como propio.
 *
 * Límite conocido (Fase 4): Pluggy no envía la clave Pix de la otra parte. Las
 * claves Pix se pueden guardar para un proveedor futuro que sí la mande, pero
 * hoy las cuentas propias se reconocen por documento (CPF/CNPJ) y por
 * banco + agencia + cuenta.
 */

import { ORDEN, RESERVA, INVERSION } from '../buckets.js';
import { POR_ID as CATEGORIAS } from '../categorias.js';
import { OPERADORES, soloDigitos } from '../predicados.js';

/** ISPB de Nu Pagamentos: pagar una factura a este banco es liquidar la tarjeta Nubank. */
export const ISPB_NUBANK = '18236120';

export const ACCIONES = ['interno', 'liquidacion', 'gasto', 'ingreso', 'nomina', 'reembolso', 'pendiente'];

/** Las reglas del usuario viven en esta franja: detrás de internos y operaciones conocidas. */
export const PRIORIDAD_USUARIO = { min: 300, max: 699, porDefecto: 500 };

export function configuracionPorDefecto() {
  return {
    propios: { documentos: [], cuentas: [], clavesPix: [] },
    pagadoresNomina: [],
    // D4: aportar a la Caixinha es un gasto de este techo, con destino «cachinha».
    caixinha: { bucket: RESERVA },
    bancosTarjetaPropia: [ISPB_NUBANK],
    reglas: [],
  };
}

const unicos = (lista) => [...new Set(lista)];

/** Limpia lo que llega de Ajustes: solo dígitos, sin duplicados, techos válidos. */
export function normalizarConfiguracion(config = {}) {
  const base = configuracionPorDefecto();
  const p = config.propios ?? {};
  const cuentas = (p.cuentas ?? [])
    .map((c) => ({ banco: soloDigitos(c?.banco), agencia: soloDigitos(c?.agencia) || null, cuenta: soloDigitos(c?.cuenta) }))
    .filter((c) => c.banco && c.cuenta);
  const bucketCaixinha = [RESERVA, INVERSION].includes(config.caixinha?.bucket) ? config.caixinha.bucket : base.caixinha.bucket;

  return {
    propios: {
      documentos: unicos((p.documentos ?? []).map(soloDigitos).filter((d) => d.length === 11 || d.length === 14)),
      cuentas,
      clavesPix: unicos((p.clavesPix ?? []).map((k) => String(k ?? '').trim()).filter(Boolean)),
    },
    pagadoresNomina: unicos((config.pagadoresNomina ?? []).map(soloDigitos).filter((d) => d.length === 11 || d.length === 14)),
    caixinha: { bucket: bucketCaixinha },
    bancosTarjetaPropia: unicos((config.bancosTarjetaPropia ?? base.bancosTarjetaPropia).map(soloDigitos).filter(Boolean)),
    reglas: Array.isArray(config.reglas) ? config.reglas : [],
  };
}

/** Recorre un AST y devuelve los operadores desconocidos. */
function operadoresDesconocidos(nodo, salida = []) {
  if (nodo == null || typeof nodo === 'boolean') return salida;
  if (typeof nodo !== 'object' || typeof nodo.op !== 'string') {
    salida.push(String(nodo?.op ?? nodo));
    return salida;
  }
  if (!OPERADORES[nodo.op]) salida.push(nodo.op);
  if (['and', 'or', 'not'].includes(nodo.op)) for (const a of nodo.args ?? []) operadoresDesconocidos(a, salida);
  return salida;
}

/**
 * Valida una regla del usuario. Una regla inválida no se aplica: nunca se
 * «arregla» sola ni se le pone una categoría por defecto.
 *
 * Forma: { id, nombre, prioridad, activa, cuando: AST, entonces: { accion, bucket?, categoryId?, destinoId? } }
 */
export function validarReglaUsuario(regla, { destinos } = {}) {
  const errores = [];
  if (!regla || typeof regla !== 'object') return { ok: false, errores: ['NO_ES_OBJETO'] };
  if (typeof regla.id !== 'string' || !regla.id) errores.push('SIN_ID');
  if (!regla.cuando || typeof regla.cuando !== 'object') errores.push('SIN_CONDICION');
  else {
    const raros = operadoresDesconocidos(regla.cuando);
    if (raros.length) errores.push(`OPERADOR_DESCONOCIDO:${raros.join(',')}`);
  }

  const e = regla.entonces ?? {};
  if (!ACCIONES.includes(e.accion)) errores.push('ACCION_INVALIDA');

  if (e.accion === 'gasto') {
    if (!ORDEN.includes(e.bucket)) errores.push('TECHO_INVALIDO');
    if (!e.categoryId && !e.destinoId) errores.push('FALTA_CATEGORIA_O_DESTINO');
  }
  if (e.categoryId != null && !CATEGORIAS[e.categoryId]) errores.push('CATEGORIA_DESCONOCIDA');
  if (e.destinoId != null && destinos) {
    const lista = destinos[e.bucket] ?? [];
    if (!lista.some((d) => d.id === e.destinoId)) errores.push('DESTINO_DESCONOCIDO');
  }
  if (e.accion === 'ingreso' && e.categoryId && CATEGORIAS[e.categoryId]?.grupo !== 'ingreso') errores.push('CATEGORIA_NO_ES_INGRESO');

  return { ok: errores.length === 0, errores };
}

/** La prioridad del usuario siempre cae en su franja. */
export function prioridadUsuario(p) {
  const n = Number.isFinite(p) ? p : PRIORIDAD_USUARIO.porDefecto;
  return Math.max(PRIORIDAD_USUARIO.min, Math.min(PRIORIDAD_USUARIO.max, n));
}
