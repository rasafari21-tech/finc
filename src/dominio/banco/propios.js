/**
 * Configuración bancaria del usuario: lo que es suyo y sus reglas.
 *
 * Todo lo que aquí se guarda lo escribe el usuario en Ajustes y vive en su
 * iPhone (almacén `settings`), nunca en el repositorio. Nada se deduce ni se
 * aprende.
 *
 * Movimiento interno = SOLO con una cuenta que el usuario habilitó como propia
 * (decisión D9). Que un movimiento lleve su CPF no lo vuelve interno: es
 * ingreso o gasto como cualquier otro.
 *
 * Una cuenta propia se identifica por banco (ISPB) y, además, por número de
 * cuenta o por nombre del titular. Pluggy no envía claves Pix (Fase 4): se
 * pueden guardar para un proveedor futuro, pero hoy no identifican nada.
 */

import { ORDEN, RESERVA, INVERSION, RECOMPENSAS } from '../buckets.js';
import { POR_ID as CATEGORIAS } from '../categorias.js';
import { OPERADORES, soloDigitos } from '../predicados.js';

/** ISPB de Nu Pagamentos: pagar una factura a este banco es liquidar la tarjeta Nubank. */
export const ISPB_NUBANK = '18236120';

export const ACCIONES = ['interno', 'rescate', 'aporte', 'liquidacion', 'gasto', 'ingreso', 'nomina', 'adelanto', 'reembolso', 'pendiente'];

/** ISPB de Banco Inter, para registrar cuentas de Inter sin buscar el número. */
export const ISPB_INTER = '00416968';

/** ISPB de Caixa Econômica Federal: de ahí llega el adelanto del sueldo (D14). */
export const ISPB_CAIXA = '00360305';

/** Las reglas del usuario viven en esta franja: detrás de internos y operaciones conocidas. */
/**
 * Versión de la reconstrucción automática del mes (D15+). Subirla rehace el
 * mes abierto una vez más. Vive aquí para que app/banco.js y app/comandos.js
 * usen el mismo valor.
 */
export const VERSION_RECONSTRUCCION = 5;

/**
 * D23: «los rescates de este mes no cuentan» (D18) se pactó el 10/12/2026
 * para los rescates que ya había. Desde el día siguiente, cada rescate de
 * Caixinha se vuelve a declarar.
 */
export const RESCATES_SE_DECLARAN_DESDE = '2026-12-11';

export const PRIORIDAD_USUARIO = { min: 300, max: 599, porDefecto: 500 };

/** Hoy: Inversión, Reserva y Plan de hotel se guardan en Caixinhas (D4). */
export const CAIXINHA_POR_DEFECTO = [
  { bucket: INVERSION, destinoId: 'cachinha' },
  { bucket: RESERVA, destinoId: 'cachinha' },
  { bucket: RECOMPENSAS, destinoId: 'plan-hotel' },
];

export function configuracionPorDefecto() {
  return {
    propios: { cuentas: [], clavesPix: [] },
    pagadoresNomina: [],
    // Destinos de FINC que se guardan en una Caixinha de Nubank. Un aporte
    // («Aplicação RDB») solo puede ser uno de estos (decisión D4 revisada).
    caixinha: { destinos: CAIXINHA_POR_DEFECTO.map((d) => ({ ...d })) },
    bancosTarjetaPropia: [ISPB_NUBANK],
    // D14: bancos desde los que llega el adelanto del sueldo. Vacío = sin ciclo.
    adelanto: { bancos: [] },
    // D21: una salida sin regla entra sola en Esenciales («Otros») en vez de preguntarse.
    salidasSinReglaAEsenciales: true,
    reglas: [],
  };
}

const unicos = (lista) => [...new Set(lista)];

/** Limpia lo que llega de Ajustes: solo dígitos, sin duplicados, techos válidos. */
export function normalizarConfiguracion(config = {}) {
  const base = configuracionPorDefecto();
  const p = config.propios ?? {};
  const cuentas = (p.cuentas ?? [])
    .map((c) => ({
      banco: soloDigitos(c?.banco),
      agencia: soloDigitos(c?.agencia) || null,
      cuenta: soloDigitos(c?.cuenta) || null,
      titular: String(c?.titular ?? '').trim() || null,
      alias: String(c?.alias ?? '').trim() || null,
    }))
    .filter((c) => c.banco && (c.cuenta || c.titular));
  const destinosCaixinha = (config.caixinha?.destinos ?? base.caixinha.destinos)
    .filter((d) => ORDEN.includes(d?.bucket) && typeof d?.destinoId === 'string' && d.destinoId)
    .map((d) => ({ bucket: d.bucket, destinoId: d.destinoId }));

  return {
    propios: {
      cuentas,
      clavesPix: unicos((p.clavesPix ?? []).map((k) => String(k ?? '').trim()).filter(Boolean)),
    },
    pagadoresNomina: unicos((config.pagadoresNomina ?? []).map(soloDigitos).filter((d) => d.length === 11 || d.length === 14)),
    caixinha: { destinos: destinosCaixinha },
    bancosTarjetaPropia: unicos((config.bancosTarjetaPropia ?? base.bancosTarjetaPropia).map(soloDigitos).filter(Boolean)),
    adelanto: { bancos: unicos((config.adelanto?.bancos ?? []).map(soloDigitos).filter(Boolean)) },
    salidasSinReglaAEsenciales: config.salidasSinReglaAEsenciales !== false,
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
