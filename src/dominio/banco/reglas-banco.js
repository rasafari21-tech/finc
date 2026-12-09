/**
 * Reglas bancarias: de un MovimientoBancario a una intención de FINC.
 *
 * Son datos, igual que las reglas núcleo (dominio/reglas.js), y se evalúan con
 * el mismo evaluador de predicados. Primera coincidencia gana:
 *
 *   100–199  internos: SOLO cuentas habilitadas como propias (D9) y rescates
 *            de Caixinha, que además abren un recordatorio de reposición (D11)
 *   200–299  operaciones bancarias conocidas (aporte a Caixinha, factura, nómina)
 *   300–599  tus reglas
 *   600–649  actividad oficial del comercio (CNAE → categoría, D10)
 *   650–699  palabras genéricas de la descripción (supermercado, farmácia…, D10)
 *   700–799  reembolsos y ajustes
 *   800–899  ingresos de terceros por defecto (D5)
 *   —        sin coincidencia: pendiente. Nunca una categoría inventada.
 *
 * Que un movimiento lleve tu CPF no lo hace interno: si la cuenta no está
 * habilitada como propia, es ingreso o gasto.
 *
 * Cada salida dice qué hacer, no lo hace: el registro lo decide después el
 * motor núcleo de FINC (D3).
 */

import { ORDEN } from '../buckets.js';
import { POR_ID as CATEGORIAS } from '../categorias.js';
import { prioridadUsuario, validarReglaUsuario } from './propios.js';
import { prefijosPorCategoria, TABLA_TEXTO } from './cnae.js';

const op = (o, ...args) => ({ op: o, args });
const y = (...args) => ({ op: 'and', args });
const no = (a) => ({ op: 'not', args: [a] });

const PALABRAS_FACTURA = ['pagamento de fatura', 'pagamento da fatura', 'pagamento fatura', 'fatura do cartao'];
const PALABRAS_REEMBOLSO = ['estorno', 'reembolso', 'devolucao', 'chargeback'];

/**
 * @param {ReturnType<import('./propios.js').normalizarConfiguracion>} config
 * @returns {Array} reglas base
 */
export function reglasBase(config) {
  const r = [];

  // --- 100: internos ------------------------------------------------------

  r.push({
    id: 'B-101',
    prioridad: 101,
    nombre: 'Rescate de Caixinha',
    cuando: y(op('metodoEs', 'inversion'), op('sentidoEs', 'credito'), op('descripcionContiene', 'resgate')),
    entonces: { accion: 'rescate' },
    porque: 'Sacar de la Caixinha no es un ingreso: es dinero tuyo que debes reponer. Queda un recordatorio hasta que lo repongas.',
  });

  if (config.propios.cuentas.length) {
    r.push({
      id: 'B-110',
      prioridad: 110,
      nombre: 'Cuenta propia habilitada',
      cuando: op('cuentaContraparteEn', ...config.propios.cuentas),
      entonces: { accion: 'interno' },
      porque: 'La otra cuenta es una de las que habilitaste como tuyas: ni gasto ni ingreso.',
    });
  }

  // --- 200: operaciones conocidas -----------------------------------------

  r.push({
    id: 'B-201',
    prioridad: 201,
    nombre: 'Aporte a Caixinha',
    cuando: y(op('metodoEs', 'inversion'), op('sentidoEs', 'debito'), op('descripcionContiene', 'aplicacao')),
    entonces: { accion: 'aporte' },
    porque: 'Primero repone lo que sacaste; lo que sobre es un aporte a uno de tus destinos en Caixinha (D4, D11).',
  });

  r.push({
    id: 'B-210',
    prioridad: 210,
    nombre: 'Pago de factura',
    cuando: y(op('sentidoEs', 'debito'), op('tipoCuentaEs', 'corriente'), op('descripcionContiene', ...PALABRAS_FACTURA)),
    entonces: { accion: 'liquidacion' },
    porque: 'Pagar la factura liquida compras que ya contaron como gasto: no es un segundo gasto.',
  });

  if (config.bancosTarjetaPropia.length) {
    r.push({
      id: 'B-211',
      prioridad: 211,
      nombre: 'Pago de factura a tu banco',
      cuando: y(op('sentidoEs', 'debito'), op('categoriaProveedorEn', 'Credit card payment'), op('bancoContraparteEn', ...config.bancosTarjetaPropia)),
      entonces: { accion: 'liquidacion' },
      porque: 'Pago de la tarjeta de tu propio banco: liquida compras ya contadas.',
    });
  }

  r.push({
    id: 'B-212',
    prioridad: 212,
    nombre: 'Pago recibido en la tarjeta',
    cuando: y(op('tipoCuentaEs', 'tarjeta'), op('sentidoEs', 'credito'), op('descripcionContiene', 'pagamento')),
    entonces: { accion: 'liquidacion' },
    porque: 'Es la otra cara del pago de la factura.',
  });

  r.push({
    id: 'B-215',
    prioridad: 215,
    nombre: 'Pago de tarjeta de otro banco',
    cuando: y(op('sentidoEs', 'debito'), op('categoriaProveedorEn', 'Credit card payment')),
    entonces: { accion: 'pendiente', motivo: 'PAGO_TARJETA_OTRO_BANCO' },
    porque: 'Las compras de esa tarjeta no se importan: decide tú si este pago es gasto o liquidación.',
  });

  if (config.pagadoresNomina.length) {
    r.push({
      id: 'B-220',
      prioridad: 220,
      nombre: 'Nómina',
      cuando: y(op('sentidoEs', 'credito'), op('documentoContraparteEn', ...config.pagadoresNomina)),
      entonces: { accion: 'nomina' },
      porque: 'Viene de un pagador que marcaste como nómina: se concilia con el ingreso mensual normal, no se suma otra vez (D5).',
    });
  }

  if (config.adelanto?.bancos?.length) {
    r.push({
      id: 'B-230',
      prioridad: 230,
      nombre: 'Sueldo desde Caixa',
      cuando: y(op('sentidoEs', 'credito'), op('bancoContraparteEn', ...config.adelanto.bancos)),
      entonces: { accion: 'adelanto' },
      porque: 'Dinero de tu sueldo que llega desde Caixa: llena las metas del mes y, si llega en los últimos días, abre el mes siguiente (D14).',
    });
  }

  // --- 600: actividad oficial del comercio (CNAE) --------------------------

  let n = 0;
  for (const [categoryId, prefijos] of prefijosPorCategoria()) {
    const cat = CATEGORIAS[categoryId];
    if (!cat?.defaultBucket) continue;
    n += 1;
    r.push({
      id: `CNAE:${categoryId}`,
      prioridad: 600 + n,
      nombre: `Comercio de ${cat.nombre.toLowerCase()} (CNAE)`,
      cuando: y(op('sentidoEs', 'debito'), op('cnaeEmpiezaPor', ...prefijos)),
      entonces: { accion: 'gasto', bucket: cat.defaultBucket, categoryId },
      porque: 'La actividad con la que el comercio está registrado en la Receita Federal corresponde a esta categoría (D10).',
    });
  }

  // --- 650: palabras genéricas en la descripción ------------------------

  TABLA_TEXTO.forEach((t, i) => {
    const cat = CATEGORIAS[t.categoryId];
    if (!cat?.defaultBucket) return;
    const condiciones = [op('sentidoEs', 'debito'), op('descripcionContiene', ...t.palabras)];
    if (t.excluir.length) condiciones.push(no(op('descripcionContiene', ...t.excluir)));
    r.push({
      id: `TEXTO:${t.categoryId}`,
      prioridad: 650 + i,
      nombre: `Descripción de ${cat.nombre.toLowerCase()}`,
      cuando: y(...condiciones),
      entonces: { accion: 'gasto', bucket: cat.defaultBucket, categoryId: t.categoryId },
      porque: 'La descripción del banco nombra este tipo de negocio. Va después del CNAE, que es el registro oficial (D10).',
    });
  });

  // --- 700: reembolsos y ajustes ------------------------------------------

  r.push({
    id: 'B-701',
    prioridad: 701,
    nombre: 'Reembolso o estorno',
    cuando: y(op('sentidoEs', 'credito'), op('descripcionContiene', ...PALABRAS_REEMBOLSO)),
    entonces: { accion: 'reembolso', categoryId: 'otro-ingreso' },
    porque: 'Una devolución entra como ingreso informal (D7).',
  });

  r.push({
    id: 'B-710',
    prioridad: 710,
    nombre: 'Cashback',
    cuando: y(op('sentidoEs', 'credito'), op('categoriaProveedorEn', 'Cashback')),
    entonces: { accion: 'ingreso', categoryId: 'otro-ingreso' },
    porque: 'El cashback es un ingreso pequeño: entra como ingreso informal.',
  });

  // --- 800: ingresos de terceros por defecto ------------------------------

  r.push({
    id: 'B-801',
    prioridad: 801,
    nombre: 'Pix recibido',
    cuando: y(op('sentidoEs', 'credito'), op('metodoEs', 'pix'), op('tipoCuentaEs', 'corriente')),
    entonces: { accion: 'ingreso', categoryId: 'otro-ingreso' },
    porque: 'Un Pix recibido de una cuenta que no habilitaste como propia es un ingreso informal (D5, D9).',
  });

  return r;
}

/**
 * Reglas del usuario, validadas y en su franja. Las inválidas se devuelven
 * aparte para enseñarlas en Ajustes; nunca se aplican.
 */
export function reglasDelUsuario(config, { destinos } = {}) {
  const validas = [];
  const invalidas = [];
  for (const regla of config.reglas ?? []) {
    if (regla?.activa === false) continue;
    const v = validarReglaUsuario(regla, { destinos });
    if (!v.ok) {
      invalidas.push({ id: regla?.id ?? null, errores: v.errores });
      continue;
    }
    validas.push({ ...regla, prioridad: prioridadUsuario(regla.prioridad), usuario: true });
  }
  return { validas, invalidas };
}

/** Todas las reglas, ordenadas. Empate de prioridad: el id decide, para que el orden sea estable. */
export function componerReglasBanco(config, opciones = {}) {
  const { validas, invalidas } = reglasDelUsuario(config, opciones);
  const reglas = [...reglasBase(config), ...validas].sort((a, b) => a.prioridad - b.prioridad || (a.id < b.id ? -1 : 1));
  return { reglas, invalidas };
}

export { ORDEN };
