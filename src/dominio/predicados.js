/**
 * Evaluador del AST de predicados de las reglas (§7.1).
 *
 * Las condiciones de las reglas son datos, no funciones. Eso permite
 * guardarlas en IndexedDB, versionarlas, evaluarlas en un worker y —lo que
 * de verdad importa— explicarle al usuario que condicion concreta se cumplio,
 * en su idioma, en vez de mostrarle el identificador de la regla.
 */

import { diaDeFecha } from './periodo.js';

/** Lee un campo del movimiento admitiendo rutas con punto. */
function campo(mov, ruta) {
  return ruta.split('.').reduce((o, k) => (o == null ? undefined : o[k]), mov);
}

function comoLista(valor) {
  if (valor == null) return [];
  return Array.isArray(valor) ? valor : [valor];
}

/**
 * Operadores disponibles. Cada uno recibe (args, mov, ctx) y devuelve booleano.
 * Añadir uno nuevo aqui lo hace utilizable por cualquier regla sin tocar nada mas.
 */
export const OPERADORES = {
  and: (args, mov, ctx) => args.every((a) => evaluar(a, mov, ctx)),
  or: (args, mov, ctx) => args.some((a) => evaluar(a, mov, ctx)),
  not: (args, mov, ctx) => !evaluar(args[0], mov, ctx),
  siempre: () => true,

  /** La categoria del movimiento esta en la lista. */
  categoriaEn: (args, mov) => args.includes(mov.categoryId),

  /** La categoria pertenece a alguno de los grupos indicados (catalogo). */
  grupoEn: (args, mov, ctx) => {
    const cat = ctx.categorias?.[mov.categoryId];
    return cat ? args.includes(cat.grupo) : false;
  },

  /** El movimiento lleva alguna de estas etiquetas. */
  tagEn: (args, mov) => comoLista(mov.tags).some((t) => args.includes(t)),

  /** El bucket propuesto es uno de estos. */
  bucketEs: (args, mov) => args.includes(mov.bucket),

  /** El tipo es 'gasto' o 'ingreso'. */
  tipoEs: (args, mov) => args.includes(mov.tipo),

  /** El tipo de comercio declarado esta en la lista. */
  comercioTipoEn: (args, mov) => args.includes(mov.comercioTipo),

  /** Un campo booleano del movimiento es verdadero. */
  campoVerdadero: (args, mov) => campo(mov, args[0]) === true,

  /** Un campo es exactamente igual a un valor. */
  campoEs: (args, mov) => campo(mov, args[0]) === args[1],

  /** Un campo tiene valor (no vacio). */
  campoPresente: (args, mov) => {
    const v = campo(mov, args[0]);
    return v !== undefined && v !== null && v !== '';
  },

  /** La nota tiene al menos N caracteres utiles. */
  notaMinima: (args, mov) => (mov.nota ?? '').trim().length >= args[0],

  /** El importe supera una fraccion del techo de su bucket. */
  fraccionDelTechoMayorQue: (args, mov, ctx) => {
    const techo = ctx.periodo?.techos?.[mov.bucket] ?? 0;
    if (techo <= 0) return false;
    return mov.importeCents / techo > args[0];
  },

  /** El importe supera una fraccion del techo de otro bucket concreto. */
  fraccionDelTechoDeMayorQue: (args, mov, ctx) => {
    const techo = ctx.periodo?.techos?.[args[0]] ?? 0;
    if (techo <= 0) return false;
    return mov.importeCents / techo > args[1];
  },

  /** La fecha local del movimiento es posterior a hoy. */
  fechaFutura: (_args, mov, ctx) => Boolean(ctx.fechaHoy) && mov.localDate > ctx.fechaHoy,

  /** Importe no positivo. */
  importeNoPositivo: (_args, mov) => !(mov.importeCents > 0),

  /** Importe absurdo: mas de N veces la mediana reciente. */
  importeAtipico: (args, mov, ctx) => {
    const mediana = ctx.medianaImporte ?? 0;
    if (mediana <= 0) return false;
    return mov.importeCents > mediana * args[0];
  },

  /** El movimiento apunta a un periodo ya cerrado. */
  periodoCerrado: (_args, mov, ctx) => Boolean(ctx.periodosCerrados?.includes(mov.periodId)),

  /** Modifica o corrige un movimiento existente. */
  esCorreccion: (_args, mov) => Boolean(mov.corrigeA),

  /**
   * Hay al menos N movimientos previos a este bucket en las ultimas H horas.
   * Cuenta el actual, de ahi el >= en vez de >.
   */
  conteoRecienteAlMenos: (args, mov, ctx) => {
    const [bucket, horas, minimo] = args;
    const recientes = ctx.movimientosRecientes ?? [];
    const desde = (mov.ts ?? 0) - horas * 3_600_000;
    const n = recientes.filter(
      (m) => m.bucket === bucket && m.tipo === 'gasto' && m.ts >= desde && m.ts <= (mov.ts ?? 0),
    ).length;
    return n + 1 >= minimo;
  },

  /** Dia del mes del movimiento dentro de un rango. */
  diaEntre: (args, mov) => {
    const d = diaDeFecha(mov.localDate ?? '0000-00-00');
    return d >= args[0] && d <= args[1];
  },

  // --- movimientos bancarios importados (dominio/banco) --------------------
  // Leen el contrato neutro MovimientoBancario (docs/banco/DISEÑO.md §2). Sobre
  // un movimiento manual de FINC devuelven false: no tienen esos campos.

  /** La descripción del banco contiene alguno de los textos (sin tildes ni mayúsculas). */
  descripcionContiene: (args, mov) => {
    const d = normalizarTexto(mov.descripcion);
    return d !== '' && args.some((t) => d.includes(normalizarTexto(t)));
  },

  sentidoEs: (args, mov) => args.includes(mov.sentido),
  metodoEs: (args, mov) => args.includes(mov.metodo),
  tipoCuentaEs: (args, mov) => args.includes(mov.tipoCuenta),
  operacionEs: (args, mov) => args.includes(mov.operacion),

  /** Categoría que puso el proveedor. Solo para reconocer operaciones, nunca para decidir techo. */
  categoriaProveedorEn: (args, mov) => args.includes(mov.categoriaProveedor),

  /** El documento (CPF/CNPJ) de la otra parte está en la lista. Compara solo dígitos. */
  documentoContraparteEn: (args, mov) => {
    const d = soloDigitos(mov.contraparte?.documento);
    return d !== '' && args.some((x) => soloDigitos(x) === d);
  },

  /**
   * El propio banco muestra el mismo documento a los dos lados: el dinero va
   * de una cuenta tuya a otra tuya. Es un dato del movimiento, no una inferencia.
   */
  mismaPersona: (_args, mov) => {
    const a = soloDigitos(mov.titular?.documento);
    return a !== '' && a === soloDigitos(mov.contraparte?.documento);
  },

  /** La cuenta de la otra parte es una de estas: [{ banco, agencia?, cuenta }]. */
  cuentaContraparteEn: (args, mov) => args.some((c) => mismaCuenta(c, mov.contraparte)),

  /** El banco (ISPB) de la otra parte está en la lista. */
  bancoContraparteEn: (args, mov) => {
    const b = soloDigitos(mov.contraparte?.banco);
    return b !== '' && args.some((x) => soloDigitos(x) === b);
  },

  /** El comercio tiene uno de estos CNPJ. */
  comercioCnpjEn: (args, mov) => {
    const c = soloDigitos(mov.comercio?.cnpj ?? (mov.contraparte?.tipoDocumento === 'CNPJ' ? mov.contraparte?.documento : null));
    return c !== '' && args.some((x) => soloDigitos(x) === c);
  },

  /** Importe en céntimos dentro de [min, max]; null deja el extremo abierto. */
  importeEntre: (args, mov) => {
    const [min, max] = args;
    const v = mov.importeCents;
    if (!Number.isFinite(v)) return false;
    return (min == null || v >= min) && (max == null || v <= max);
  },
};

/** Minúsculas, sin tildes ni espacios repetidos. */
export function normalizarTexto(texto) {
  return String(texto ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function soloDigitos(valor) {
  return String(valor ?? '').replace(/\D/g, '');
}

/** Misma cuenta: banco y número coinciden; la agencia solo si las dos la traen. */
function mismaCuenta(a, b) {
  if (!a || !b) return false;
  const [ba, bb] = [soloDigitos(a.banco), soloDigitos(b.banco)];
  const [ca, cb] = [soloDigitos(a.cuenta), soloDigitos(b.cuenta)];
  if (!ba || !bb || !ca || !cb || ba !== bb || ca.replace(/^0+/, '') !== cb.replace(/^0+/, '')) return false;
  const [aa, ab] = [soloDigitos(a.agencia), soloDigitos(b.agencia)];
  return !aa || !ab || aa.replace(/^0+/, '') === ab.replace(/^0+/, '');
}

/**
 * Evalua un nodo del AST.
 * Un operador desconocido devuelve false en vez de lanzar: una regla rota no
 * puede impedir que el usuario registre un gasto.
 */
export function evaluar(nodo, mov, ctx = {}) {
  if (nodo == null) return false;
  if (typeof nodo === 'boolean') return nodo;
  const fn = OPERADORES[nodo.op];
  if (!fn) {
    if (ctx.onOperadorDesconocido) ctx.onOperadorDesconocido(nodo.op);
    return false;
  }
  return Boolean(fn(nodo.args ?? [], mov, ctx));
}

/**
 * Describe en lenguaje natural que parte del predicado se cumplio.
 * Es lo que convierte un rechazo en una explicacion (§7.3).
 */
export function explicar(nodo, mov, ctx = {}) {
  if (nodo == null) return [];
  if (nodo.op === 'and' || nodo.op === 'or') {
    return (nodo.args ?? []).flatMap((a) => explicar(a, mov, ctx));
  }
  if (nodo.op === 'not') return [];
  if (!evaluar(nodo, mov, ctx)) return [];

  const a = nodo.args ?? [];
  switch (nodo.op) {
    case 'categoriaEn':
      return [`la categoría es «${ctx.categorias?.[mov.categoryId]?.nombre ?? mov.categoryId}»`];
    case 'grupoEn':
      return [`pertenece al grupo «${a.join(' o ')}»`];
    case 'tagEn':
      return [`lleva la etiqueta «${a.join(' o ')}»`];
    case 'bucketEs':
      return [`lo estás guardando en ${a.join(' o ')}`];
    case 'comercioTipoEn':
      return [`el comercio es de tipo «${a.join(' o ')}»`];
    case 'fraccionDelTechoMayorQue':
      return [`supera el ${Math.round(a[0] * 100)} % del techo`];
    case 'fechaFutura':
      return ['la fecha es posterior a hoy'];
    case 'importeAtipico':
      return [`el importe es ${a[0]}× mayor de lo habitual`];
    case 'periodoCerrado':
      return ['el mes ya está cerrado'];
    case 'conteoRecienteAlMenos':
      return [`es el ${a[2]}.º movimiento a ${a[0]} en ${a[1]} h`];
    case 'descripcionContiene':
      return [`la descripción del banco contiene «${a.find((t) => normalizarTexto(mov.descripcion).includes(normalizarTexto(t)))}»`];
    case 'sentidoEs':
      return [mov.sentido === 'credito' ? 'es una entrada de dinero' : 'es una salida de dinero'];
    case 'metodoEs':
      return [`el método es ${mov.metodo}`];
    case 'tipoCuentaEs':
      return [mov.tipoCuenta === 'tarjeta' ? 'es de la tarjeta de crédito' : 'es de la cuenta corriente'];
    case 'categoriaProveedorEn':
      return [`el banco lo clasifica como «${mov.categoriaProveedor}»`];
    case 'documentoContraparteEn':
      return ['el documento de la otra parte está en tu lista'];
    case 'mismaPersona':
      return ['el banco muestra tu mismo documento a los dos lados'];
    case 'cuentaContraparteEn':
      return ['la cuenta de destino u origen está en tu lista'];
    case 'bancoContraparteEn':
      return ['el banco de la otra parte está en tu lista'];
    case 'comercioCnpjEn':
      return ['el CNPJ del comercio está en la regla'];
    case 'importeEntre':
      return ['el importe está en el rango de la regla'];
    default:
      return [];
  }
}
