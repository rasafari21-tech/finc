/**
 * Clasificación bancaria determinista (Fase 6), con datos ficticios en el
 * contrato neutro MovimientoBancario. Ningún dato es real.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { crearClasificador, clasificar } from '../src/dominio/banco/clasificar.js';
import { normalizarConfiguracion, validarReglaUsuario, configuracionPorDefecto, ISPB_NUBANK, ISPB_INTER } from '../src/dominio/banco/propios.js';
import { TABLA_CNAE, buscarCnae } from '../src/dominio/banco/cnae.js';
import { POR_ID as CATEGORIAS } from '../src/dominio/categorias.js';
import { DESTINOS_POR_DEFECTO } from '../src/dominio/destinos.js';
import { evaluar } from '../src/dominio/predicados.js';

const CPF_YO = '000.000.001-91';
const CPF_OTRO = '000.000.002-72';
const CNPJ_EMPRESA = '11.111.111/0001-11';
const CNPJ_MERCADO = '22.222.222/0001-22';

const yo = { nombre: 'Titular', documento: CPF_YO, tipoDocumento: 'CPF', banco: ISPB_NUBANK, agencia: '0001', cuenta: '1111' };
const yoOtroBanco = { ...yo, banco: '00000000', cuenta: '9999' };
const tercero = { nombre: 'Persona', documento: CPF_OTRO, tipoDocumento: 'CPF', banco: '00000001', agencia: '0002', cuenta: '2222' };

function mov(extra = {}) {
  return {
    idExterno: 'pluggy:x',
    proveedor: 'pluggy',
    cuentaId: 'acc-1',
    tipoCuenta: 'corriente',
    sentido: 'debito',
    importeCents: 1000,
    fechaISO: '2026-11-10T15:00:00Z',
    localDate: '2026-11-10',
    estado: 'confirmado',
    descripcion: '',
    metodo: 'pix',
    operacion: 'PIX',
    contraparte: null,
    titular: null,
    comercio: null,
    tarjeta: null,
    categoriaProveedor: null,
    huella: 'h'.repeat(64),
    eliminado: false,
    ...extra,
  };
}

const pixEnviado = mov({ descripcion: 'Transferência enviada pelo Pix', contraparte: tercero, titular: yo, categoriaProveedor: 'Transfers' });
const pixRecibido = mov({ sentido: 'credito', descripcion: 'Transferência recebida pelo Pix', contraparte: tercero, titular: yo, categoriaProveedor: 'Transfers' });
const aporte = mov({ descripcion: 'Aplicação RDB', metodo: 'inversion', operacion: 'RESGATE_APLIC_FINANCEIRA', categoriaProveedor: 'Investments' });
const rescate = mov({ sentido: 'credito', descripcion: 'Resgate RDB', metodo: 'inversion', operacion: 'RESGATE_APLIC_FINANCEIRA', categoriaProveedor: 'Investments', titular: yo });
const compraMercado = mov({ descripcion: 'Mercado Ficticio', contraparte: { ...tercero, nombre: 'Mercado', documento: CNPJ_MERCADO, tipoDocumento: 'CNPJ' }, comercio: { nombre: 'Mercado Ficticio LTDA', cnpj: CNPJ_MERCADO, cnae: '4711302', categoria: 'Groceries' }, categoriaProveedor: 'Groceries' });
const compraDebito = mov({ descripcion: 'Compra no débito', metodo: 'tarjeta', operacion: 'CARTAO', categoriaProveedor: 'Shopping' });

// =========================================================================
// Sin configuración
// =========================================================================

test('Pix enviado a un tercero sin regla: pendiente, nunca una categoría inventada', () => {
  const c = clasificar(pixEnviado, {});
  assert.equal(c.accion, 'pendiente');
  assert.equal(c.motivo, 'SIN_REGLA');
  assert.equal(c.bucket, null);
  assert.equal(c.categoryId, null);
});

test('compra con débito sin regla ni pista: pendiente', () => {
  assert.equal(clasificar(compraDebito, {}).accion, 'pendiente');
});

test('Pix recibido de un tercero: ingreso informal por defecto (D5)', () => {
  const c = clasificar(pixRecibido, {});
  assert.equal(c.accion, 'ingreso');
  assert.equal(c.ruleId, 'B-801');
  assert.equal(c.categoryId, 'otro-ingreso');
});

test('aporte a Caixinha: acción «aporte», sin techo fijo (se resuelve con tus destinos, D4)', () => {
  const c = clasificar(aporte, {});
  assert.equal(c.accion, 'aporte');
  assert.equal(c.ruleId, 'B-201');
  assert.equal(c.bucket, null);
});

test('rescate de Caixinha: «rescate» (ni ingreso ni gasto; abre una reposición, D11)', () => {
  const c = clasificar(rescate, {});
  assert.equal(c.accion, 'rescate');
  assert.equal(c.ruleId, 'B-101');
});

test('aporte y rescate llegan con la misma operación y aun así no se confunden', () => {
  assert.equal(aporte.operacion, rescate.operacion);
  assert.notEqual(clasificar(aporte, {}).accion, clasificar(rescate, {}).accion);
});

// =========================================================================
// Transferencias propias (§8)
// =========================================================================

test('tu mismo CPF a los dos lados NO basta: si la cuenta no está habilitada, es ingreso o gasto (D9)', () => {
  const enviada = mov({ descripcion: 'Pix', contraparte: yoOtroBanco, titular: yo, categoriaProveedor: 'Same person transfer' });
  const recibida = mov({ sentido: 'credito', descripcion: 'Pix', contraparte: yoOtroBanco, titular: yo, categoriaProveedor: 'Same person transfer' });
  assert.equal(clasificar(enviada, {}).accion, 'pendiente');
  assert.equal(clasificar(recibida, {}).accion, 'ingreso');
});

test('cuenta habilitada por banco + número: interno en los dos sentidos', () => {
  const config = { propios: { cuentas: [{ banco: '00000000', cuenta: '0009999' }] } };
  const enviada = mov({ descripcion: 'Pix', contraparte: yoOtroBanco, titular: yo });
  const recibida = mov({ sentido: 'credito', descripcion: 'Pix', contraparte: yoOtroBanco, titular: yo });
  assert.equal(clasificar(enviada, config).accion, 'interno');
  assert.equal(clasificar(recibida, config).ruleId, 'B-110');
});

test('cuenta habilitada por banco + titular (sin número): interno; mismo titular en otro banco no', () => {
  const config = { propios: { cuentas: [{ banco: ISPB_INTER, titular: 'Titular  Ficticio Inter' }] } };
  const deInter = { nombre: 'TITULAR FICTÍCIO INTER', documento: CPF_YO, tipoDocumento: 'CPF', banco: ISPB_INTER, agencia: '0001', cuenta: '5555' };
  assert.equal(clasificar(mov({ sentido: 'credito', descripcion: 'Pix', contraparte: deInter }), config).accion, 'interno');
  const otroBanco = { ...deInter, banco: '00000000' };
  assert.equal(clasificar(mov({ sentido: 'credito', descripcion: 'Pix', contraparte: otroBanco }), config).accion, 'ingreso');
  const otroTitular = { ...deInter, nombre: 'Otra Persona' };
  assert.equal(clasificar(mov({ sentido: 'credito', descripcion: 'Pix', contraparte: otroTitular }), config).accion, 'ingreso');
});

test('si la regla trae número de cuenta, un número distinto no es la misma cuenta', () => {
  const config = { propios: { cuentas: [{ banco: '00000000', cuenta: '1234' }] } };
  assert.equal(clasificar(mov({ sentido: 'credito', descripcion: 'Pix', contraparte: yoOtroBanco }), config).accion, 'ingreso');
});

// =========================================================================
// Tarjeta y facturas (§9)
// =========================================================================

test('pago de factura desde la cuenta: liquidación, nunca un segundo gasto', () => {
  const pago = mov({ descripcion: 'Pagamento de fatura', metodo: 'otro', operacion: null });
  const c = clasificar(pago, {});
  assert.equal(c.accion, 'liquidacion');
  assert.equal(c.bucket, null);
});

test('pago a la tarjeta de tu propio banco (por ISPB): liquidación', () => {
  const pago = mov({ descripcion: 'Pagamento', categoriaProveedor: 'Credit card payment', contraparte: { nombre: 'Nu', documento: '18.236.120/0001-58', tipoDocumento: 'CNPJ', banco: ISPB_NUBANK } });
  assert.equal(clasificar(pago, {}).ruleId, 'B-211');
});

test('pago a una tarjeta de otro banco: pendiente, decides tú', () => {
  const pago = mov({ descripcion: 'Pix', categoriaProveedor: 'Credit card payment', contraparte: { nombre: 'Otro', documento: CNPJ_EMPRESA, tipoDocumento: 'CNPJ', banco: '99999999' } });
  const c = clasificar(pago, {});
  assert.equal(c.accion, 'pendiente');
  assert.equal(c.motivo, 'PAGO_TARJETA_OTRO_BANCO');
});

test('pago recibido en la cuenta de la tarjeta: liquidación', () => {
  const c = clasificar(mov({ tipoCuenta: 'tarjeta', sentido: 'credito', descripcion: 'Pagamento recebido', metodo: 'tarjeta' }), {});
  assert.equal(c.accion, 'liquidacion');
});

test('compra a plazos con la tarjeta: la regla del comercio clasifica cada cuota', () => {
  const cuota = mov({ tipoCuenta: 'tarjeta', descripcion: 'Loja Ficticia 2/3', metodo: 'tarjeta', operacion: null, tarjeta: { facturaId: null, cuota: 2, totalCuotas: 3, fechaCompra: '2026-10-10' } });
  const config = { reglas: [{ id: 'U-loja', nombre: 'Loja', cuando: { op: 'descripcionContiene', args: ['loja ficticia'] }, entonces: { accion: 'gasto', bucket: 'RECOMPENSAS', categoryId: 'ropa' } }] };
  const c = clasificar(cuota, config);
  assert.equal(c.accion, 'gasto');
  assert.equal(c.categoryId, 'ropa');
  assert.equal(c.usuario, true);
});

// =========================================================================
// Ingresos, nómina, reembolsos
// =========================================================================

test('nómina de un pagador registrado: se concilia, no es ingreso nuevo (D5)', () => {
  const sueldo = mov({ sentido: 'credito', descripcion: 'Salário', contraparte: { nombre: 'Empresa', documento: CNPJ_EMPRESA, tipoDocumento: 'CNPJ' }, titular: yo });
  // Sin configurar es un Pix recibido más (B-801). Configurado el pagador, la
  // regla de nómina (220) va antes que el ingreso por defecto (801).
  assert.equal(clasificar(sueldo, {}).accion, 'ingreso');
  const c = clasificar(sueldo, { pagadoresNomina: [CNPJ_EMPRESA] });
  assert.equal(c.accion, 'nomina');
  assert.equal(c.ruleId, 'B-220');
});

test('estorno: ingreso informal (D7)', () => {
  const c = clasificar(mov({ sentido: 'credito', descripcion: 'Estorno de compra', metodo: 'tarjeta', tipoCuenta: 'tarjeta' }), {});
  assert.equal(c.accion, 'reembolso');
  assert.equal(c.categoryId, 'otro-ingreso');
});

test('cashback: ingreso informal', () => {
  const c = clasificar(mov({ sentido: 'credito', descripcion: 'Cashback', categoriaProveedor: 'Cashback', contraparte: tercero }), {});
  assert.equal(c.ruleId, 'B-710');
  assert.equal(c.accion, 'ingreso');
});

test('un Pix recibido de un pagador con regla propia usa tu categoría, no la de por defecto', () => {
  const config = { reglas: [{ id: 'U-citas', nombre: 'Citas', cuando: { op: 'documentoContraparteEn', args: [CPF_OTRO] }, entonces: { accion: 'ingreso', categoryId: 'atencion' } }] };
  const c = clasificar(pixRecibido, config);
  assert.equal(c.ruleId, 'U-citas');
  assert.equal(c.categoryId, 'atencion');
});

// =========================================================================
// Reglas del usuario
// =========================================================================

test('regla por CNPJ del comercio: gasto en Esenciales, categoría existente', () => {
  const config = { reglas: [{ id: 'U-mercado', nombre: 'Mercado', cuando: { op: 'comercioCnpjEn', args: [CNPJ_MERCADO] }, entonces: { accion: 'gasto', bucket: 'ESENCIALES', categoryId: 'mercado' } }] };
  const c = clasificar(compraMercado, config);
  assert.equal(c.accion, 'gasto');
  assert.equal(c.bucket, 'ESENCIALES');
  assert.equal(c.categoryId, 'mercado');
  assert.ok(c.explicacion.some((t) => t.includes('CNPJ')));
});

test('las reglas del usuario no pueden saltarse los internos ni las operaciones conocidas', () => {
  const config = { reglas: [{ id: 'U-todo', prioridad: 1, cuando: { op: 'siempre' }, entonces: { accion: 'gasto', bucket: 'ESENCIALES', categoryId: 'mercado' } }] };
  const { reglas } = crearClasificador(config);
  assert.equal(reglas.find((r) => r.id === 'U-todo').prioridad, 300);
  assert.equal(clasificar(rescate, config).accion, 'rescate');
  assert.equal(clasificar(aporte, config).ruleId, 'B-201');
  assert.equal(clasificar(compraDebito, config).ruleId, 'U-todo');
});

test('una regla con categoría inexistente no se aplica y se informa', () => {
  const config = { reglas: [{ id: 'U-mala', cuando: { op: 'siempre' }, entonces: { accion: 'gasto', bucket: 'ESENCIALES', categoryId: 'no-existe' } }] };
  const cl = crearClasificador(config);
  assert.deepEqual(cl.invalidas, [{ id: 'U-mala', errores: ['CATEGORIA_DESCONOCIDA'] }]);
  assert.equal(cl.clasificar(compraDebito).accion, 'pendiente');
});

test('validación de reglas: techo, destino y operadores', () => {
  const destinos = DESTINOS_POR_DEFECTO;
  assert.deepEqual(validarReglaUsuario({ id: 'a', cuando: { op: 'inventado' }, entonces: { accion: 'gasto', bucket: 'X' } }, { destinos }).errores, ['OPERADOR_DESCONOCIDO:inventado', 'TECHO_INVALIDO', 'FALTA_CATEGORIA_O_DESTINO']);
  assert.deepEqual(validarReglaUsuario({ id: 'b', cuando: { op: 'siempre' }, entonces: { accion: 'gasto', bucket: 'RESERVA', destinoId: 'plan-hotel' } }, { destinos }).errores, ['DESTINO_DESCONOCIDO']);
  assert.deepEqual(validarReglaUsuario({ id: 'c', cuando: { op: 'siempre' }, entonces: { accion: 'ingreso', categoryId: 'mercado' } }).errores, ['CATEGORIA_NO_ES_INGRESO']);
  assert.equal(validarReglaUsuario({ id: 'd', cuando: { op: 'siempre' }, entonces: { accion: 'gasto', bucket: 'INVERSION', destinoId: 'cachinha' } }, { destinos }).ok, true);
});

test('una regla desactivada no se aplica', () => {
  const config = { reglas: [{ id: 'U-off', activa: false, cuando: { op: 'siempre' }, entonces: { accion: 'gasto', bucket: 'ESENCIALES', categoryId: 'mercado' } }] };
  assert.equal(clasificar(compraDebito, config).accion, 'pendiente');
});

// =========================================================================
// Garantías
// =========================================================================

test('determinista: misma entrada, misma salida; no muta nada', () => {
  const config = { propios: { cuentas: [{ banco: '00000001', cuenta: '2222' }] }, reglas: [] };
  const copia = structuredClone(config);
  const m = structuredClone(pixEnviado);
  const a = clasificar(m, config);
  const b = clasificar(m, config);
  assert.deepEqual(a, b);
  assert.deepEqual(config, copia);
  assert.deepEqual(m, pixEnviado);
});

test('importe cero: pendiente', () => {
  assert.equal(clasificar(mov({ importeCents: 0 }), {}).motivo, 'IMPORTE_CERO');
});

test('configuración: cuentas sin banco o sin número ni titular se descartan; destinos de Caixinha por defecto', () => {
  const c = normalizarConfiguracion({ propios: { cuentas: [{ banco: '18236120', cuenta: '' }, { banco: '', cuenta: '1' }, { banco: ISPB_INTER, titular: ' Alguien ' }] } });
  assert.deepEqual(c.propios.cuentas, [{ banco: ISPB_INTER, agencia: null, cuenta: null, titular: 'Alguien', alias: null }]);
  assert.deepEqual(c.caixinha.destinos, [
    { bucket: 'INVERSION', destinoId: 'cachinha' },
    { bucket: 'RESERVA', destinoId: 'cachinha' },
    { bucket: 'RECOMPENSAS', destinoId: 'plan-hotel' },
  ]);
  assert.deepEqual(configuracionPorDefecto().bancosTarjetaPropia, [ISPB_NUBANK]);
});

// =========================================================================
// CNAE: actividad oficial del comercio (D10)
// =========================================================================

const conCnae = (cnae, extra = {}) => mov({ descripcion: 'Compra', comercio: { nombre: 'Comercio', cnpj: CNPJ_MERCADO, cnae, categoria: null }, ...extra });

test('supermercado por CNAE: Esenciales / Supermercado sin intervención', () => {
  const c = clasificar(conCnae('4711302'), {});
  assert.equal(c.accion, 'gasto');
  assert.equal(c.ruleId, 'CNAE:mercado');
  assert.equal(c.bucket, 'ESENCIALES');
  assert.equal(c.categoryId, 'mercado');
  assert.ok(c.explicacion.some((t) => t.includes('4711302')));
});

test('farmacia, gasolinera, luz, telefonía: Esenciales con su categoría', () => {
  assert.equal(clasificar(conCnae('4771701'), {}).categoryId, 'salud');
  assert.equal(clasificar(conCnae('4731800'), {}).categoryId, 'transporte');
  assert.equal(clasificar(conCnae('3514000'), {}).categoryId, 'servicios');
  assert.equal(clasificar(conCnae('6120501'), {}).categoryId, 'internet');
  for (const cnae of ['4771701', '4731800', '3514000', '6120501']) assert.equal(clasificar(conCnae(cnae), {}).bucket, 'ESENCIALES');
});

test('restaurante por CNAE: Recompensas', () => {
  const c = clasificar(conCnae('5611201'), {});
  assert.equal(c.bucket, 'RECOMPENSAS');
  assert.equal(c.categoryId, 'restaurante');
});

test('CNAE ambiguo o desconocido: pendiente', () => {
  assert.equal(clasificar(conCnae('4772500'), {}).accion, 'pendiente'); // perfumería: higiene o estética
  assert.equal(clasificar(conCnae('4923001'), {}).accion, 'pendiente'); // taxi
  assert.equal(clasificar(conCnae('9999999'), {}).accion, 'pendiente');
  assert.equal(clasificar(mov({ descripcion: 'Compra', comercio: { nombre: 'x', cnae: null } }), {}).accion, 'pendiente');
});

test('CNAE solo en salidas: un crédito de un supermercado no es gasto', () => {
  assert.notEqual(clasificar(conCnae('4711302', { sentido: 'credito' }), {}).accion, 'gasto');
});

test('tu regla manda sobre el CNAE', () => {
  const config = { reglas: [{ id: 'U-m', cuando: { op: 'comercioCnpjEn', args: [CNPJ_MERCADO] }, entonces: { accion: 'gasto', bucket: 'RECOMPENSAS', categoryId: 'ocio' } }] };
  assert.equal(clasificar(conCnae('4711302'), config).ruleId, 'U-m');
});

test('compra con tarjeta sin datos del comercio: la descripción «Supermercado…» basta', () => {
  const c = clasificar(mov({ descripcion: 'SUPERMERCADO FICTICIO LTDA', metodo: 'tarjeta', operacion: 'CARTAO' }), {});
  assert.equal(c.ruleId, 'TEXTO:mercado');
  assert.equal(c.bucket, 'ESENCIALES');
  assert.equal(clasificar(mov({ descripcion: 'Drogaria Ficticia', metodo: 'tarjeta' }), {}).categoryId, 'salud');
  assert.equal(clasificar(mov({ descripcion: 'Auto Posto Ficticio', metodo: 'tarjeta' }), {}).categoryId, 'transporte');
});

test('«Mercado Livre» y «Mercado Pago» no son supermercados', () => {
  for (const d of ['MERCADO LIVRE', 'Mercadolivre*Loja', 'MERCADO PAGO*TIENDA', 'mercadopago']) {
    assert.equal(clasificar(mov({ descripcion: d, metodo: 'tarjeta' }), {}).accion, 'pendiente', d);
  }
});

test('el CNAE manda sobre el texto', () => {
  const c = clasificar(mov({ descripcion: 'Restaurante do Mercado', comercio: { cnae: '4711302' } }), {});
  assert.equal(c.ruleId, 'CNAE:mercado');
});

test('tabla CNAE: categorías del catálogo, sin prefijos repetidos ni solapados entre categorías', () => {
  const vistos = new Set();
  for (const e of TABLA_CNAE) {
    assert.ok(CATEGORIAS[e.categoryId]?.defaultBucket, `${e.prefijo} → ${e.categoryId}`);
    assert.ok(!vistos.has(e.prefijo), `repetido ${e.prefijo}`);
    vistos.add(e.prefijo);
    for (const otro of TABLA_CNAE) {
      if (otro !== e && otro.prefijo.startsWith(e.prefijo)) assert.equal(otro.categoryId, e.categoryId, `${otro.prefijo} solapa con ${e.prefijo}`);
    }
  }
  assert.equal(buscarCnae('47.11-3/02').categoryId, 'mercado');
});

test('los operadores bancarios no disparan sobre un movimiento manual de FINC', () => {
  const manual = { tipo: 'gasto', bucket: 'ESENCIALES', importeCents: 1000, categoryId: 'mercado' };
  for (const nodo of [{ op: 'descripcionContiene', args: ['a'] }, { op: 'mismaPersona' }, { op: 'documentoContraparteEn', args: [CPF_YO] }, { op: 'sentidoEs', args: ['debito'] }]) {
    assert.equal(evaluar(nodo, manual, {}), false, nodo.op);
  }
});

test('cuenta propia sin nombre en Pluggy: el titular de la descripción basta (y tolera Gonzales/Gonzalez)', async () => {
  const { crearClasificador } = await import('../src/dominio/banco/clasificar.js');
  const cl = crearClasificador({ propios: { cuentas: [{ banco: '00416968', titular: 'Ana Maria Ficticia Gonzales' }] } });
  const base = { idExterno: 'pluggy:x', sentido: 'debito', importeCents: 2100, localDate: '2026-12-01', metodo: 'pix', operacion: 'PIX', tipoCuenta: 'corriente' };
  const propia = cl.clasificar({ ...base, descripcion: 'Transferência enviada pelo Pix|Ana Maria Ficticia Gonzalez', contraparte: { nombre: null, documento: '***', tipoDocumento: 'CPF', banco: '00416968' } });
  assert.equal(propia.accion, 'interno');
  const otroBanco = cl.clasificar({ ...base, descripcion: 'Transferência enviada pelo Pix|Ana Maria Ficticia Gonzalez', contraparte: { nombre: null, documento: '***', tipoDocumento: 'CPF', banco: '18236120' } });
  assert.notEqual(otroBanco.accion, 'interno');
});
