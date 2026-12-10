/**
 * Ciclo de sueldo en partes (decisión D14).
 *
 * El sueldo no entra de golpe el día 1: llega un adelanto (~R$200, desde
 * Caixa, en los últimos días del mes) y el resto (~R$700) como ingresos
 * sueltos a lo largo del ciclo. La meta mensual sigue siendo el ingreso normal
 * (p. ej. R$900) repartido con los pesos de siempre (50/25/15/10), y el
 * dinero que entra va llenando esas metas en el orden que eligió el usuario.
 * Lo que pase de la meta es ingreso informal, como siempre.
 *
 * Funciones puras: sin disco, sin reloj, sin DOM.
 */

import { ORDEN, RESERVA, INVERSION, RECOMPENSAS, ESENCIALES, ceros } from './buckets.js';
import { diasEnPeriodo } from './periodo.js';

/** Orden elegido: primero lo que se guarda, al final lo que se gasta. */
export const ORDEN_LLENADO_POR_DEFECTO = [RESERVA, INVERSION, RECOMPENSAS, ESENCIALES];

/**
 * Día del mes desde el que un adelanto de Caixa abre el ciclo siguiente.
 * 20: en el historial real los adelantos llegaron los días 24, 25 y 29; otros
 * ingresos de Caixa a mitad de mes (6, 19) no deben abrir el mes.
 */
export const DIA_ADELANTO_POR_DEFECTO = 20;

/**
 * Metas por techo: meta × pesos, por resto mayor para que sumen exacto.
 * @param {number} metaCents
 * @param {Object} pesos en puntos básicos (suman 10.000)
 */
export function metasDe(metaCents, pesos) {
  const salida = ceros();
  const restos = [];
  let asignado = 0;
  for (const b of ORDEN) {
    const exacto = (metaCents * (pesos[b] ?? 0)) / 10_000;
    salida[b] = Math.floor(exacto);
    asignado += salida[b];
    restos.push([b, exacto - salida[b]]);
  }
  restos.sort((a, b) => b[1] - a[1] || ORDEN.indexOf(a[0]) - ORDEN.indexOf(b[0]));
  for (let i = 0; asignado < metaCents && i < restos.length; i++, asignado++) salida[restos[i][0]] += 1;
  return salida;
}

/**
 * Reparte un ingreso entre lo que falta de cada meta, en orden.
 *
 * @param {Object} p
 * @param {number} p.importeCents
 * @param {Object} p.metas     metas por techo
 * @param {Object} p.llenado   lo ya llenado por techo en este ciclo
 * @param {string[]} [p.orden]
 * @returns {{ partes: Object, sobranteCents: number }}
 */
export function llenarMetas({ importeCents, metas, llenado = ceros(), orden = ORDEN_LLENADO_POR_DEFECTO }) {
  const partes = ceros();
  let queda = importeCents;
  const recorrido = [...orden, ...ORDEN.filter((b) => !orden.includes(b))];
  for (const b of recorrido) {
    if (queda <= 0) break;
    const falta = Math.max(0, (metas[b] ?? 0) - (llenado[b] ?? 0));
    const pone = Math.min(queda, falta);
    partes[b] += pone;
    queda -= pone;
  }
  return { partes, sobranteCents: queda };
}

/** Fecha local (YYYY-MM-DD) en que empezó el periodo: su inicio anticipado o el día 1. */
export function inicioDe(periodo) {
  return periodo?.inicio ?? `${periodo.id}-01`;
}

function diasEntre(a, b) {
  return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);
}

/**
 * Día del ciclo y su duración. Un periodo normal va del 1 al último día del
 * mes; uno anticipado, del día del adelanto al último día de su mes.
 */
export function diaDelCiclo(periodo, fechaHoy) {
  const inicio = inicioDe(periodo);
  const fin = `${periodo.id}-${String(diasEnPeriodo(periodo.id)).padStart(2, '0')}`;
  const total = diasEntre(inicio, fin) + 1;
  const dia = Math.min(total, Math.max(1, diasEntre(inicio, fechaHoy) + 1));
  return { dia, total };
}

/** Marca de ritmo del ciclo, en tanto por uno. */
export function ritmoDelCiclo(periodo, fechaHoy) {
  const { dia, total } = diaDelCiclo(periodo, fechaHoy);
  return Math.min(1, dia / total);
}
