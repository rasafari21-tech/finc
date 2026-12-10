/**
 * Clasificador bancario determinista.
 *
 * Función pura: el mismo movimiento con la misma configuración da siempre el
 * mismo resultado. Sin modelos, sin aprendizaje, sin historial de comercios:
 * solo las reglas de reglas-banco.js, que puedes leer y cambiar.
 */

import { evaluar, explicar, nombreEnDescripcion } from '../predicados.js';
import { categoriaDe } from '../destinos.js';
import { normalizarConfiguracion } from './propios.js';
import { componerReglasBanco } from './reglas-banco.js';

/**
 * @typedef {Object} Clasificacion
 * @property {'interno'|'liquidacion'|'gasto'|'ingreso'|'nomina'|'reembolso'|'pendiente'} accion
 * @property {string|null} ruleId       regla que decidió; null si ninguna
 * @property {string|null} nombre       nombre legible de la regla
 * @property {string|null} bucket       techo (solo gasto)
 * @property {string|null} categoryId   del catálogo existente de FINC
 * @property {string|null} destinoId
 * @property {string|null} motivo       por qué queda pendiente
 * @property {string[]} explicacion     condiciones que se cumplieron, en español
 * @property {string|null} porque
 */

function resultado(regla, mov, ctx) {
  const e = regla.entonces;
  const categoryId = e.categoryId ?? (e.destinoId && e.bucket ? categoriaDe(e.destinoId, e.bucket) : null);
  return {
    accion: e.accion,
    ruleId: regla.id,
    nombre: regla.nombre ?? null,
    bucket: e.accion === 'gasto' ? e.bucket : null,
    categoryId,
    destinoId: e.destinoId ?? null,
    motivo: e.motivo ?? null,
    explicacion: explicar(regla.cuando, mov, ctx),
    porque: regla.porque ?? null,
    usuario: Boolean(regla.usuario),
  };
}

function pendiente(motivo, porque) {
  return { accion: 'pendiente', ruleId: null, nombre: null, bucket: null, categoryId: null, destinoId: null, motivo, explicacion: [], porque, usuario: false };
}

/**
 * Prepara la configuración una vez y devuelve un clasificador reutilizable.
 * @param {Object} configuracion  la de Ajustes (se normaliza aquí)
 * @param {Object} [opciones]     { destinos } de ajustes, para validar reglas
 */
export function crearClasificador(configuracion, opciones = {}) {
  const config = normalizarConfiguracion(configuracion);
  const { reglas, invalidas } = componerReglasBanco(config, opciones);
  const ctx = {};

  /** @returns {Clasificacion} */
  function clasificar(mov) {
    if (!mov || typeof mov !== 'object') return pendiente('MOVIMIENTO_INVALIDO', 'El movimiento no tiene la forma esperada.');
    if (!(mov.importeCents > 0)) return pendiente('IMPORTE_CERO', 'Un movimiento sin importe no se contabiliza solo.');

    for (const regla of reglas) {
      if (evaluar(regla.cuando, mov, ctx)) return resultado(regla, mov, ctx);
    }
    return pendiente('SIN_REGLA', 'Ninguna regla lo reconoce. Clasifícalo tú o crea una regla para este comercio.');
  }

  return { clasificar, reglas, invalidas, config };
}

/** Atajo para un solo movimiento. */
export function clasificar(mov, configuracion, opciones) {
  return crearClasificador(configuracion, opciones).clasificar(mov);
}

/**
 * Quién está al otro lado, para enseñarlo. Pluggy a veces no da el nombre de
 * la contraparte de un Pix, pero Nubank lo pone en la descripción tras «|»
 * («Transferência enviada pelo Pix|Daimy Pom»).
 */
export function quienEs(mov) {
  const directo = mov?.comercio?.nombre || mov?.contraparte?.nombre;
  if (directo) return String(directo).trim();
  return nombreEnDescripcion(mov?.descripcion);
}
