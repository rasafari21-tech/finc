/**
 * Clasificación bancaria determinista (Fase 6), con datos ficticios en el
 * contrato neutro MovimientoBancario. Ningún dato es real.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { crearClasificador, clasificar } from '../src/dominio/banco/clasificar.js';
import { normalizarConfiguracion, validarReglaUsuario, configuracionPorDefecto, ISPB_NUBANK } from '../src/dominio/banco/propios.js';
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

test('compra con débito sin regla: pendiente', () => {
  assert.equal(clasificar(compraDebito, {}).accion, 'pendiente');
});

test('Pix recibido de un tercero: ingreso informal por defecto (D5)', () => {
  const c = clasificar(pixRecibido, {});
  assert.equal(c.accion, 'ingreso');
  assert.equal(c.ruleId, 'B-801');
  assert.equal(c.categoryId, 'otro-ingreso');
});

test('aporte a Caixinha: gasto de Reserva con destino cachinha (D4)', () => {
  const c = clasificar(aporte, {});
  assert.equal(c.accion, 'gasto');
  assert.equal(c.ruleId, 'B-201');
  assert.equal(c.bucket, 'RESERVA');
  assert.equal(c.destinoId, 'cachinha');
  assert.equal(c.categoryId, 'emergencia');
});

test('aporte a Caixinha con el techo configurado en Inversión', () => {
  const c = clasificar(aporte, { caixinha: { bucket: 'INVERSION' } });
  assert.equal(c.bucket, 'INVERSION');
  assert.equal(c.categoryId, 'indexado');
});

test('rescate de Caixinha: interno, no es ingreso (D4)', () => {
  const c = clasificar(rescate, {});
  assert.equal(c.accion, 'interno');
  assert.equal(c.ruleId, 'B-101');
});

test('aporte y rescate llegan con la misma operación y aun así no se confunden', () => {
  assert.equal(aporte.operacion, rescate.operacion);
  assert.notEqual(clasificar(aporte, {}).accion, clasificar(rescate, {}).accion);
});

// =========================================================================
// Transferencias propias (§8)
// =========================================================================

test('el banco muestra tu documento a los dos lados: interno sin configurar nada', () => {
  const enviada = mov({ descripcion: 'Pix', contraparte: yoOtroBanco, titular: yo, categoriaProveedor: 'Same person transfer' });
  const recibida = mov({ sentido: 'credito', descripcion: 'Pix', contraparte: yoOtroBanco, titular: yo, categoriaProveedor: 'Same person transfer' });
  assert.equal(clasificar(enviada, {}).accion, 'interno');
  assert.equal(clasificar(recibida, {}).accion, 'interno');
  assert.equal(clasificar(recibida, {}).ruleId, 'B-105');
});

test('transferencia a un documento registrado como propio: interno, ni gasto ni ingreso', () => {
  const config = { propios: { documentos: ['00000000272'] } }; // el «tercero» declarado como propio (p. ej. CNPJ de tu empresa)
  assert.equal(clasificar(pixEnviado, config).accion, 'interno');
  assert.equal(clasificar(pixEnviado, config).ruleId, 'B-110');
  assert.equal(clasificar(pixRecibido, config).accion, 'interno');
});

test('transferencia a una cuenta registrada como propia', () => {
  const config = { propios: { cuentas: [{ banco: '00000001', agencia: '2', cuenta: '0002222' }] } };
  const c = clasificar(pixEnviado, config);
  assert.equal(c.accion, 'interno');
  assert.equal(c.ruleId, 'B-111');
});

test('el banco dice «misma persona» pero los datos no coinciden: pendiente, no ingreso', () => {
  const dudoso = mov({ sentido: 'credito', descripcion: 'Pix', contraparte: tercero, titular: yo, categoriaProveedor: 'Same person transfer' });
  const c = clasificar(dudoso, {});
  assert.equal(c.accion, 'pendiente');
  assert.equal(c.motivo, 'POSIBLE_TRANSFERENCIA_PROPIA');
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
  assert.equal(clasificar(rescate, config).accion, 'interno');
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
  const config = { propios: { documentos: [CPF_OTRO] }, reglas: [] };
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

test('configuración: se limpian documentos y cuentas; el techo de Caixinha solo Reserva o Inversión', () => {
  const c = normalizarConfiguracion({ propios: { documentos: ['000.000.001-91', '00000000191', 'abc', '123'], cuentas: [{ banco: '18236120', cuenta: '' }] }, caixinha: { bucket: 'RECOMPENSAS' } });
  assert.deepEqual(c.propios.documentos, ['00000000191']);
  assert.deepEqual(c.propios.cuentas, []);
  assert.equal(c.caixinha.bucket, 'RESERVA');
  assert.deepEqual(configuracionPorDefecto().bancosTarjetaPropia, [ISPB_NUBANK]);
});

test('los operadores bancarios no disparan sobre un movimiento manual de FINC', () => {
  const manual = { tipo: 'gasto', bucket: 'ESENCIALES', importeCents: 1000, categoryId: 'mercado' };
  for (const nodo of [{ op: 'descripcionContiene', args: ['a'] }, { op: 'mismaPersona' }, { op: 'documentoContraparteEn', args: [CPF_YO] }, { op: 'sentidoEs', args: ['debito'] }]) {
    assert.equal(evaluar(nodo, manual, {}), false, nodo.op);
  }
});
