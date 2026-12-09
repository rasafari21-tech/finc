/**
 * Reglas bancarias: de un MovimientoBancario a una intención de FINC.
 *
 * Son datos, igual que las reglas núcleo (dominio/reglas.js), y se evalúan con
 * el mismo evaluador de predicados. Primera coincidencia gana:
 *
 *   100–199  movimientos internos (tus cuentas, rescate de Caixinha)
 *   200–299  operaciones bancarias conocidas (Caixinha, factura, nómina)
 *   300–699  tus reglas de categoría
 *   700–799  reembolsos y ajustes
 *   800–899  ingresos de terceros por defecto (D5)
 *   —        sin coincidencia: pendiente. Nunca una categoría inventada.
 *
 * Las reglas base se construyen desde tu configuración: si no registraste
 * ningún documento propio, la regla que lo usa no existe.
 *
 * Cada salida dice qué hacer, no lo hace: el registro lo decide después el
 * motor núcleo de FINC (D3).
 */

import { ORDEN } from '../buckets.js';
import { prioridadUsuario, validarReglaUsuario } from './propios.js';

const op = (o, ...args) => ({ op: o, args });
const y = (...args) => ({ op: 'and', args });
const no = (a) => ({ op: 'not', args: [a] });

const PALABRAS_FACTURA = ['pagamento de fatura', 'pagamento da fatura', 'pagamento fatura', 'fatura do cartao'];
const PALABRAS_REEMBOLSO = ['estorno', 'reembolso', 'devolucao', 'chargeback'];

/**
 * @param {ReturnType<import('./propios.js').normalizarConfiguracion>} config
 * @returns {Array} reglas base ordenadas
 */
export function reglasBase(config) {
  const r = [];

  // --- 100: internos ------------------------------------------------------

  r.push({
    id: 'B-101',
    prioridad: 101,
    nombre: 'Rescate de Caixinha',
    cuando: y(op('metodoEs', 'inversion'), op('sentidoEs', 'credito'), op('descripcionContiene', 'resgate')),
    entonces: { accion: 'interno' },
    porque: 'Sacar dinero de la Caixinha mueve dinero entre tus cuentas: no es un ingreso (D4).',
  });

  r.push({
    id: 'B-105',
    prioridad: 105,
    nombre: 'Mismo titular a los dos lados',
    cuando: op('mismaPersona'),
    entonces: { accion: 'interno' },
    porque: 'El banco muestra tu mismo documento en origen y destino.',
  });

  if (config.propios.documentos.length) {
    r.push({
      id: 'B-110',
      prioridad: 110,
      nombre: 'Documento propio',
      cuando: op('documentoContraparteEn', ...config.propios.documentos),
      entonces: { accion: 'interno' },
      porque: 'La otra parte es un documento que registraste como tuyo.',
    });
  }

  if (config.propios.cuentas.length) {
    r.push({
      id: 'B-111',
      prioridad: 111,
      nombre: 'Cuenta propia',
      cuando: op('cuentaContraparteEn', ...config.propios.cuentas),
      entonces: { accion: 'interno' },
      porque: 'La cuenta de la otra parte la registraste como tuya.',
    });
  }

  r.push({
    id: 'B-150',
    prioridad: 150,
    nombre: 'Posible transferencia propia sin configurar',
    cuando: op('categoriaProveedorEn', 'Same person transfer'),
    entonces: { accion: 'pendiente', motivo: 'POSIBLE_TRANSFERENCIA_PROPIA' },
    porque: 'El banco cree que es entre cuentas tuyas, pero no coincide con tus datos. Confírmalo o registra esa cuenta como propia.',
  });

  // --- 200: operaciones conocidas -----------------------------------------

  r.push({
    id: 'B-201',
    prioridad: 201,
    nombre: 'Aporte a Caixinha',
    cuando: y(op('metodoEs', 'inversion'), op('sentidoEs', 'debito'), op('descripcionContiene', 'aplicacao')),
    entonces: { accion: 'gasto', bucket: config.caixinha.bucket, destinoId: 'cachinha' },
    porque: 'Guardar en la Caixinha cuenta en FINC como gasto del techo, con destino Cachinha (D4).',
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
    nombre: 'Pix recibido de un tercero',
    cuando: y(op('sentidoEs', 'credito'), op('metodoEs', 'pix'), op('tipoCuentaEs', 'corriente'), no(op('categoriaProveedorEn', 'Same person transfer'))),
    entonces: { accion: 'ingreso', categoryId: 'otro-ingreso' },
    porque: 'Un Pix de otra persona entra como ingreso informal (D5). Crea una regla si quieres otra categoría para ese pagador.',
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
