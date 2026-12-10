/**
 * Caixinha: rescates que hay que reponer y aportes (decisiones D4 y D11).
 *
 * - Un rescate no es ingreso: abre una deuda de reposición por su importe.
 * - Un aporte salda primero las deudas abiertas, de la más antigua a la más
 *   reciente. Esa parte NO vuelve a gastar techo: ese dinero ya contó la
 *   primera vez que se guardó.
 * - Lo que sobre del aporte es un aporte nuevo a uno de tus destinos en
 *   Caixinha. Si apuntaste en FINC un movimiento que coincide, se enlaza; si
 *   no, queda pendiente con tus destinos como opciones. Nunca se adivina.
 *
 * Funciones puras e idempotentes: aplicar dos veces el mismo rescate o el
 * mismo aporte (por su id externo) no cambia nada.
 */

import { formatear } from '../dinero.js';

const DIA_MS = 86_400_000;

/**
 * @typedef {Object} Deuda
 * @property {string} id            idExterno del rescate
 * @property {string} fecha         YYYY-MM-DD del rescate
 * @property {number} importeCents
 * @property {number} pendienteCents
 * @property {Array<{aporteId: string, cents: number, fecha: string}>} abonos
 */

const ordenar = (deudas) => [...deudas].sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : a.id < b.id ? -1 : 1));

/** Abre la deuda de un rescate. Idempotente por id. */
export function registrarRescate(deudas, { idExterno, localDate, importeCents }) {
  if (!(importeCents > 0)) return deudas;
  if (deudas.some((d) => d.id === idExterno)) return deudas;
  return ordenar([...deudas, { id: idExterno, fecha: localDate, importeCents, pendienteCents: importeCents, abonos: [] }]);
}

export function totalPendiente(deudas) {
  return deudas.reduce((t, d) => t + d.pendienteCents, 0);
}

export function abiertas(deudas) {
  return deudas.filter((d) => d.pendienteCents > 0);
}

/**
 * Aplica un aporte a las deudas abiertas anteriores o del mismo día.
 * @returns {{ deudas: Deuda[], reposicionCents: number, restoCents: number, abonos: Array }}
 */
export function saldarConAporte(deudas, { idExterno, localDate, importeCents }) {
  // Idempotencia: si este aporte ya abonó algo, se devuelve lo mismo.
  const previos = deudas.flatMap((d) => d.abonos.filter((a) => a.aporteId === idExterno).map((a) => ({ deudaId: d.id, cents: a.cents })));
  if (previos.length) {
    const repuesto = previos.reduce((t, a) => t + a.cents, 0);
    return { deudas, reposicionCents: repuesto, restoCents: Math.max(0, importeCents - repuesto), abonos: previos };
  }

  let disponible = importeCents;
  const abonos = [];
  const nuevas = ordenar(deudas).map((d) => {
    if (disponible <= 0 || d.pendienteCents <= 0 || d.fecha > localDate) return d;
    const cents = Math.min(disponible, d.pendienteCents);
    disponible -= cents;
    abonos.push({ deudaId: d.id, cents });
    return { ...d, pendienteCents: d.pendienteCents - cents, abonos: [...d.abonos, { aporteId: idExterno, cents, fecha: localDate }] };
  });
  return { deudas: nuevas, reposicionCents: importeCents - disponible, restoCents: disponible, abonos };
}

function diasEntre(a, b) {
  return Math.abs(Date.parse(`${a}T12:00:00Z`) - Date.parse(`${b}T12:00:00Z`)) / DIA_MS;
}

/**
 * Decide qué es un aporte a Caixinha.
 *
 * @param {Object} p
 * @param {Object} p.aporte            MovimientoBancario clasificado como aporte
 * @param {Deuda[]} p.deudas
 * @param {Array} p.manuales           movimientos de FINC del periodo (gasto, origen manual)
 * @param {Array<{bucket, destinoId}>} p.destinosCaixinha  de la configuración
 * @param {number} [p.toleranciaDias]
 * @returns {{ deudas, reposicionCents, restoCents, resultado: Object }}
 *   resultado.tipo: 'reposicion' (todo era reponer) | 'enlazar' | 'pendiente'
 */
export function resolverAporte({ aporte, deudas, manuales = [], destinosCaixinha, toleranciaDias = 2 }) {
  const s = saldarConAporte(deudas, aporte);
  const base = { deudas: s.deudas, reposicionCents: s.reposicionCents, restoCents: s.restoCents };

  if (s.restoCents === 0) return { ...base, resultado: { tipo: 'reposicion' } };

  const esDestinoCaixinha = (m) => destinosCaixinha.some((d) => d.bucket === m.bucket && d.destinoId === m.destinoId);
  const candidatos = manuales.filter(
    (m) =>
      m.tipo === 'gasto' &&
      (m.origen ?? 'manual') === 'manual' &&
      !m.externalRef &&
      esDestinoCaixinha(m) &&
      m.importeCents === s.restoCents &&
      diasEntre(m.localDate, aporte.localDate) <= toleranciaDias,
  );

  if (candidatos.length === 1) {
    return { ...base, resultado: { tipo: 'enlazar', movementId: candidatos[0].id, bucket: candidatos[0].bucket, destinoId: candidatos[0].destinoId } };
  }
  return {
    ...base,
    resultado: {
      tipo: 'pendiente',
      motivo: candidatos.length > 1 ? 'VARIOS_CANDIDATOS' : 'ELEGIR_CAIXINHA',
      candidatos: candidatos.map((m) => m.id),
      opciones: destinosCaixinha.map((d) => ({ ...d })),
    },
  };
}

/**
 * ¿A qué Caixinha fue? Nubank no lo dice (Pluggy da cada aporte como un CDB
 * suelto, sin nombre de Caixinha), así que se deduce de tus metas, siempre
 * con las mismas reglas y en este orden:
 *
 *   1. COMPLETA_META   el importe es justo lo que le falta a una meta.
 *   2. IMPORTE_DE_META el importe es justo una meta entera (135 = Reserva…).
 *   3. FALTA_EN_META   la primera meta, en tu orden de llenado, que aún no
 *                      está completa (lo que no quepa en su techo sale de
 *                      Esenciales, D19).
 *   4. CABE_EN_TECHO   el primer techo, en ese orden, con margen para él.
 *
 * Si ninguna regla da exactamente una Caixinha, devuelve null y FINC pregunta.
 * Un techo con dos destinos en Caixinha es ambiguo: nunca se elige solo.
 *
 * @param {Object} p
 * @param {number} p.importeCents          lo que queda del aporte tras reponer
 * @param {Array<{bucket, destinoId}>} p.destinos  tus Caixinhas configuradas
 * @param {Object} p.metas      meta del mes por techo (céntimos)
 * @param {Object} p.enviado    ya aportado este mes a cada techo (céntimos)
 * @param {Object} p.margenes   techo − gastado por techo (céntimos)
 * @param {string[]} p.orden    orden de llenado
 * @returns {{bucket, destinoId, regla: string} | null}
 */
export function elegirCaixinha({ importeCents, destinos, metas = {}, enviado = {}, margenes = {}, orden = [] }) {
  if (!(importeCents > 0)) return null;
  const porTecho = new Map();
  for (const d of destinos) porTecho.set(d.bucket, [...(porTecho.get(d.bucket) ?? []), d]);
  const unicos = [...porTecho.values()].filter((l) => l.length === 1).map(([d]) => d);
  const enOrden = [...unicos].sort((a, b) => idx(orden, a.bucket) - idx(orden, b.bucket));
  const meta = (d) => metas[d.bucket] ?? 0;
  const falta = (d) => Math.max(0, meta(d) - (enviado[d.bucket] ?? 0));
  const cabe = (d) => (margenes[d.bucket] ?? 0) >= importeCents;
  const solo = (lista, regla) => (lista.length === 1 ? { bucket: lista[0].bucket, destinoId: lista[0].destinoId, regla } : null);

  return (
    solo(unicos.filter((d) => falta(d) > 0 && falta(d) === importeCents), 'COMPLETA_META') ??
    solo(unicos.filter((d) => meta(d) > 0 && meta(d) === importeCents), 'IMPORTE_DE_META') ??
    primero(enOrden.filter((d) => falta(d) > 0), 'FALTA_EN_META') ??
    primero(enOrden.filter(cabe), 'CABE_EN_TECHO')
  );
}

function idx(orden, b) {
  const i = orden.indexOf(b);
  return i < 0 ? orden.length : i;
}

function primero(lista, regla) {
  return lista.length ? { bucket: lista[0].bucket, destinoId: lista[0].destinoId, regla } : null;
}

/** Texto del recordatorio, o null si no hay nada que reponer. */
export function recordatorio(deudas, { formato = formatear } = {}) {
  const abiertasYa = abiertas(deudas);
  if (!abiertasYa.length) return null;
  const total = totalPendiente(abiertasYa);
  const desde = abiertasYa[0].fecha;
  const [, m, d] = desde.split('-');
  return {
    totalCents: total,
    deudas: abiertasYa.length,
    desde,
    texto: `Debes reponer ${formato(total)} en la Caixinha (desde el ${d}/${m}).`,
  };
}
