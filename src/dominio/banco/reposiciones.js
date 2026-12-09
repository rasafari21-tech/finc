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
