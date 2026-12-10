/**
 * Sueldo en partes (D14): metas sobre el ingreso normal, llenado en orden,
 * cierre anticipado con el adelanto de Caixa. Datos ficticios.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { metasDe, llenarMetas, diaDelCiclo, ritmoDelCiclo } from '../src/dominio/ciclo.js';
import { crearMotorMemoria } from '../src/datos/motor-memoria.js';
import { crearBovedaInerte } from '../src/datos/boveda.js';
import { crearRepo } from '../src/datos/repo.js';
import { crearComandos } from '../src/app/comandos.js';
import { crearBanco } from '../src/app/banco.js';
import { relojFalso } from '../src/app/reloj.js';
import { ISPB_CAIXA } from '../src/dominio/banco/propios.js';
import { PESOS_POR_DEFECTO } from '../src/dominio/buckets.js';

const u = (n) => n * 100;

// =========================================================================
// Dominio
// =========================================================================

test('metas sobre R$900 con 50/25/15/10', () => {
  assert.deepEqual(metasDe(u(900), PESOS_POR_DEFECTO), { ESENCIALES: u(450), INVERSION: u(225), RESERVA: u(135), RECOMPENSAS: u(90) });
});

test('el adelanto llena Reserva y luego Inversión; los 700 completan el resto', () => {
  const metas = metasDe(u(900), PESOS_POR_DEFECTO);
  const a = llenarMetas({ importeCents: u(200), metas });
  assert.deepEqual(a.partes, { ESENCIALES: 0, INVERSION: u(65), RESERVA: u(135), RECOMPENSAS: 0 });
  const b = llenarMetas({ importeCents: u(700), metas, llenado: a.partes });
  assert.deepEqual(b.partes, { ESENCIALES: u(450), INVERSION: u(160), RESERVA: 0, RECOMPENSAS: u(90) });
  assert.equal(b.sobranteCents, 0);
  const c = llenarMetas({ importeCents: u(100), metas, llenado: { ESENCIALES: u(450), INVERSION: u(225), RESERVA: u(135), RECOMPENSAS: u(90) } });
  assert.equal(c.sobranteCents, u(100));
});

test('día y ritmo de un ciclo que empezó el 28 de noviembre', () => {
  const p = { id: '2026-12', inicio: '2026-11-28' };
  assert.deepEqual(diaDelCiclo(p, '2026-11-28'), { dia: 1, total: 34 });
  assert.deepEqual(diaDelCiclo(p, '2026-12-01'), { dia: 4, total: 34 });
  assert.equal(ritmoDelCiclo({ id: '2026-12' }, '2026-12-31'), 1);
  assert.deepEqual(diaDelCiclo({ id: '2026-12' }, '2026-12-09'), { dia: 9, total: 31 });
});

// =========================================================================
// Con la app
// =========================================================================

async function montar(fecha = '2026-11-10T12:00:00Z', { ciclo = true } = {}) {
  const reloj = relojFalso(fecha, 'UTC');
  const motor = await crearMotorMemoria({ persistir: false }).abrir();
  const repo = crearRepo(motor, crearBovedaInerte());
  const comandos = crearComandos(repo, reloj);
  await comandos.arrancar();
  await comandos.configurarIngresoNormal(u(900)); // noviembre: ingreso fijo ya aplicado
  if (ciclo) await comandos.configurarCiclo({ activo: true });
  const banco = crearBanco(repo, comandos, reloj);
  if (ciclo) await banco.config.fijarAdelanto([ISPB_CAIXA]);
  return { reloj, repo, comandos, banco };
}

let n = 0;
const credito = (reales, localDate, contraparte) => {
  n += 1;
  return {
    idExterno: `pluggy:c${n}`, proveedor: 'pluggy', cuentaId: 'acc', tipoCuenta: 'corriente', sentido: 'credito',
    importeCents: u(reales), fechaISO: `${localDate}T15:00:00.000Z`, localDate, estado: 'confirmado',
    descripcion: 'Transferência recebida', metodo: 'pix', operacion: 'PIX', contraparte, titular: null,
    comercio: null, tarjeta: null, categoriaProveedor: 'Transfers', huella: `h${n}`.padEnd(64, '0'), eliminado: false,
  };
};
const desdeCaixa = (reales, fecha) => credito(reales, fecha, { nombre: 'Titular', documento: '000.000.001-91', tipoDocumento: 'CPF', banco: ISPB_CAIXA, cuenta: '7777' });
const deCliente = (reales, fecha) => credito(reales, fecha, { nombre: 'Cliente', documento: '000.000.002-72', tipoDocumento: 'CPF', banco: '00000001', cuenta: '2222' });

test('el adelanto de Caixa el 28: cierra noviembre y diciembre empieza ese día con Reserva e Inversión llenas primero', async () => {
  const { reloj, comandos, banco, repo } = await montar();
  reloj.fijar('2026-11-28T18:00:00Z');
  const a = desdeCaixa(200, '2026-11-28');
  await banco.recibir([{ seq: 1, idExterno: a.idExterno, eliminado: false, mov: a }]);
  await banco.procesar();

  const nov = await repo.periodo('2026-11');
  assert.equal(nov.status, 'cerrado');
  const dic = await comandos.periodoActual();
  assert.equal(dic.id, '2026-12');
  assert.equal(dic.inicio, '2026-11-28');
  assert.equal(dic.techos.RESERVA, u(135));
  assert.equal(dic.techos.INVERSION, u(65));
  assert.equal(dic.techos.ESENCIALES, 0);
  assert.equal(dic.ingresoTotal, u(200)); // sin los 900 fijos
});

test('lo que gastas el 29 de noviembre cuenta en el ciclo de diciembre', async () => {
  const { reloj, comandos } = await montar();
  reloj.fijar('2026-11-28T18:00:00Z');
  await comandos.iniciarCicloAnticipado('2026-11-28');
  reloj.fijar('2026-11-29T12:00:00Z');
  const g = await comandos.registrarGasto({ bucket: 'RESERVA', destinoId: 'cachinha', importeCents: u(10), razonReserva: 'OTRO_JUSTIFICADO' });
  assert.equal(g.ok, true);
  assert.equal(g.movimiento.periodId, '2026-12');
  assert.equal((await comandos.periodoActual()).totales.RESERVA, u(10));
});

test('el día 1 no vuelve a cerrar nada ni mete los 900 fijos', async () => {
  const { reloj, comandos, repo } = await montar();
  reloj.fijar('2026-11-28T18:00:00Z');
  await comandos.iniciarCicloAnticipado('2026-11-28');
  await comandos.registrarIngreso({ importeCents: u(200) });
  reloj.fijar('2026-12-01T09:00:00Z');
  const cierres = await comandos.asegurarPeriodos();
  assert.equal(cierres.length, 0);
  const dic = await comandos.periodoActual();
  assert.equal(dic.status, 'abierto');
  assert.equal(dic.ingresoTotal, u(200));
  assert.equal((await repo.periodosCerrados()).length, 1);
});

test('los ingresos de clientes completan la meta en orden; lo que pasa de 900 es informal', async () => {
  const { reloj, comandos, banco } = await montar();
  reloj.fijar('2026-11-28T18:00:00Z');
  const entradas = [desdeCaixa(200, '2026-11-28')];
  await banco.recibir(entradas.map((m, i) => ({ seq: i + 1, idExterno: m.idExterno, eliminado: false, mov: m })));
  await banco.procesar();
  reloj.fijar('2026-12-06T12:00:00Z');
  const resto = [deCliente(300, '2026-12-03'), deCliente(400, '2026-12-05'), deCliente(100, '2026-12-06')];
  await banco.recibir(resto.map((m, i) => ({ seq: i + 10, idExterno: m.idExterno, eliminado: false, mov: m })));
  await banco.procesar();
  const dic = await comandos.periodoActual();
  // meta: 450/225/135/90 + 100 extra informal, a Esenciales (D19, D20)
  assert.deepEqual(dic.techos, { ESENCIALES: u(450 + 100), INVERSION: u(225), RESERVA: u(135), RECOMPENSAS: u(90) });
  assert.equal(dic.ingresoTotal, u(1000));
});

test('activar el ciclo a mitad de mes no cuenta el sueldo dos veces', async () => {
  const { comandos } = await montar('2026-12-09T12:00:00Z'); // diciembre ya recibió los 900 fijos
  const antes = await comandos.periodoActual();
  assert.equal(antes.ingresoTotal, u(900));
  const r = await comandos.registrarIngreso({ importeCents: u(100) });
  // la meta ya estaba cumplida por el ingreso fijo: todo va como informal
  assert.deepEqual(r.deMeta, { ESENCIALES: 0, INVERSION: 0, RESERVA: 0, RECOMPENSAS: 0 });
  assert.equal(r.reparto.ESENCIALES + r.reparto.RESERVA, u(100));
});

test('un adelanto que llega antes del día 25 no adelanta el mes: solo llena metas', async () => {
  const { reloj, comandos, banco } = await montar('2026-12-02T12:00:00Z');
  await comandos.configurarCiclo({ activo: true });
  reloj.fijar('2026-12-10T12:00:00Z');
  const a = desdeCaixa(200, '2026-12-10');
  await banco.recibir([{ seq: 1, idExterno: a.idExterno, eliminado: false, mov: a }]);
  await banco.procesar();
  assert.equal((await comandos.periodoActual()).id, '2026-12');
});

test('un segundo ingreso desde Caixa tras el adelanto no vuelve a cerrar el mes', async () => {
  const { reloj, comandos, banco, repo } = await montar();
  reloj.fijar('2026-11-28T18:00:00Z');
  const a = desdeCaixa(200, '2026-11-28');
  const b = desdeCaixa(50, '2026-11-29');
  await banco.recibir([{ seq: 1, idExterno: a.idExterno, eliminado: false, mov: a }]);
  await banco.procesar();
  reloj.fijar('2026-11-29T18:00:00Z');
  await banco.recibir([{ seq: 2, idExterno: b.idExterno, eliminado: false, mov: b }]);
  await banco.procesar();
  assert.equal((await repo.periodosCerrados()).length, 1);
  assert.equal((await comandos.periodoActual()).ingresoTotal, u(250));
});

test('con el ciclo desactivado todo funciona como antes', async () => {
  const { reloj, comandos } = await montar('2026-11-10T12:00:00Z', { ciclo: false });
  const r = await comandos.iniciarCicloAnticipado('2026-11-28');
  assert.equal(r.codigo, 'CICLO_INACTIVO');
  reloj.fijar('2026-12-01T09:00:00Z');
  await comandos.asegurarPeriodos();
  assert.equal((await comandos.periodoActual()).ingresoTotal, u(900));
});

test('la meta sigue al ingreso mensual aunque se cambie después de activar el ciclo', async () => {
  const { reloj, comandos } = await montar('2026-11-10T12:00:00Z'); // ciclo activado con ingreso de 900
  await comandos.configurarIngresoNormal(u(1000), { aplicarYa: false });
  reloj.fijar('2026-11-28T18:00:00Z');
  await comandos.iniciarCicloAnticipado('2026-11-28');
  const r = await comandos.registrarIngreso({ importeCents: u(200) });
  // meta 1000 con 50/25/15/10: Reserva 150, luego Inversión 50
  assert.equal(r.deMeta.RESERVA, u(150));
  assert.equal(r.deMeta.INVERSION, u(50));
});

// =========================================================================
// Reconstruir el mes con Nubank («el banco manda»)
// =========================================================================

const gastoSuper = (reales, fecha) => {
  n += 1;
  return {
    idExterno: `pluggy:g${n}`, proveedor: 'pluggy', cuentaId: 'acc', tipoCuenta: 'corriente', sentido: 'debito',
    importeCents: u(reales), fechaISO: `${fecha}T15:00:00.000Z`, localDate: fecha, estado: 'confirmado',
    descripcion: 'Super', metodo: 'pix', operacion: 'PIX', contraparte: null, titular: null,
    comercio: { nombre: 'Super Ficticio', cnpj: '22.222.222/0001-22', cnae: '4711302', categoria: null },
    tarjeta: null, categoriaProveedor: null, huella: `g${n}`.padEnd(64, '0'), eliminado: false,
  };
};

async function mesComoElTuyo() {
  // Diciembre con los 900 fijos y apuntes manuales que no cuadran con el banco.
  const ctx = await montar('2026-12-02T12:00:00Z', { ciclo: false });
  const { reloj, comandos, banco } = ctx;
  await comandos.registrarGasto({ bucket: 'ESENCIALES', categoryId: 'mercado', importeCents: u(40), ts: Date.parse('2026-12-03T10:00:00Z') });
  await comandos.registrarGasto({ bucket: 'ESENCIALES', categoryId: 'transporte', importeCents: u(15), ts: Date.parse('2026-12-04T10:00:00Z') });
  await comandos.registrarIngreso({ importeCents: u(80), ts: Date.parse('2026-12-05T10:00:00Z') });
  await comandos.configurarCiclo({ activo: true });
  await banco.config.fijarAdelanto([ISPB_CAIXA]);
  reloj.fijar('2026-12-09T20:00:00Z');
  const delBanco = [desdeCaixa(200, '2026-11-28'), gastoSuper(30, '2026-11-29'), gastoSuper(35, '2026-12-03'), deCliente(300, '2026-12-05'), deCliente(400, '2026-12-07')];
  await banco.recibir(delBanco.map((m, i) => ({ seq: i + 1, idExterno: m.idExterno, eliminado: false, mov: m })));
  await banco.procesar(); // lo de noviembre queda como historial; lo de diciembre se cruza con lo manual
  return { ...ctx, delBanco };
}

test('reconstruir: quita lo manual y el fijo, empieza con el adelanto y rehace todo con el banco', async () => {
  const { comandos, banco, repo } = await mesComoElTuyo();
  const r = await banco.reconstruirMes();
  assert.equal(r.ok, true);
  assert.equal(r.inicio, '2026-11-28');

  const dic = await comandos.periodoActual();
  assert.equal(dic.inicio, '2026-11-28');
  const libro = await repo.movimientos({ periodId: dic.id });
  assert.ok(libro.every((m) => m.origen === 'nubank'), 'solo queda lo del banco');
  // ingresos: 200 + 300 + 400 = 900 → meta exacta en orden
  assert.equal(dic.ingresoTotal, u(900));
  assert.deepEqual(dic.techos, { ESENCIALES: u(450), INVERSION: u(225), RESERVA: u(135), RECOMPENSAS: u(90) });
  // gastos del banco: 30 (29/11) + 35 (3/12) en Esenciales
  assert.equal(dic.totales.ESENCIALES, u(65));
  assert.ok(await banco.hayCopiaReconstruccion());
});

test('deshacer la reconstrucción deja todo exactamente como estaba', async () => {
  const { comandos, banco } = await mesComoElTuyo();
  const antes = await comandos.periodoActual();
  await banco.reconstruirMes();
  const r = await banco.deshacerReconstruccion();
  assert.equal(r.ok, true);
  const despues = await comandos.periodoActual();
  assert.deepEqual(despues.techos, antes.techos);
  assert.deepEqual(despues.totales, antes.totales);
  assert.equal(despues.ingresoTotal, antes.ingresoTotal);
});

test('reconstruir conserva tus decisiones de «no contarlo» y «entre mis cuentas»', async () => {
  const { banco, repo, delBanco } = await mesComoElTuyo();
  const otro = deCliente(55, '2026-12-08');
  await banco.recibir([{ seq: 50, idExterno: otro.idExterno, eliminado: false, mov: otro }]);
  await banco.procesar();
  // lo marcas como entre tus cuentas
  await repo.guardarBanco({ ...(await repo.bancoRegistro(otro.idExterno)), estado: 'interno', decididoPor: 'usuario' });
  await banco.reconstruirMes();
  assert.equal((await repo.bancoRegistro(otro.idExterno)).estado, 'interno');
  assert.ok(delBanco.length);
});

// =========================================================================
// Automático: sin botones
// =========================================================================

test('sin emparejar no se activa nada; emparejado, el sueldo en partes queda configurado solo', async () => {
  const { comandos, banco, repo } = await montar('2026-12-02T12:00:00Z', { ciclo: false });
  assert.equal((await banco.asegurarConfiguracion({ emparejado: false })).cambiado, false);
  assert.equal((await repo.ajustes()).ciclo, undefined);
  assert.equal((await banco.asegurarConfiguracion({ emparejado: true })).cambiado, true);
  const a = await repo.ajustes();
  assert.equal(a.ciclo.activo, true);
  assert.equal(a.ciclo.diaAdelanto, 20);
  assert.deepEqual((await banco.config.leer()).adelanto.bancos, [ISPB_CAIXA]);
  assert.equal((await banco.asegurarConfiguracion({ emparejado: true })).cambiado, false);
  assert.ok(comandos);
});

test('un ciclo configurado con el día 25 antiguo pasa al 20', async () => {
  const { repo, banco, comandos } = await montar('2026-12-02T12:00:00Z', { ciclo: false });
  await comandos.configurarCiclo({ activo: true, diaAdelanto: 25 });
  await banco.asegurarConfiguracion({ emparejado: true });
  assert.equal((await repo.ajustes()).ciclo.diaAdelanto, 20);
});

test('el mes se rehace con el banco una sola vez, sin botones', async () => {
  const { banco, comandos } = await mesComoElTuyo();
  const r1 = await banco.asegurarMesDesdeBanco();
  assert.equal(r1.ok, true);
  assert.equal(r1.inicio, '2026-11-28');
  const tras = await comandos.periodoActual();
  // apuntas algo a mano después: la siguiente sincronización no lo borra
  await comandos.registrarGasto({ bucket: 'ESENCIALES', categoryId: 'mercado', importeCents: u(7) });
  assert.equal(await banco.asegurarMesDesdeBanco(), null);
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, tras.totales.ESENCIALES + u(7));
});

test('un mes que empieza con el adelanto ya nace del banco: no se reconstruye', async () => {
  const { reloj, comandos, banco } = await montar();
  reloj.fijar('2026-11-28T18:00:00Z');
  await comandos.iniciarCicloAnticipado('2026-11-28');
  assert.equal(await banco.asegurarMesDesdeBanco(), null);
});

test('el adelanto se ve en el historial como «Adelanto de sueldo (Caixa)» con su fecha real', async () => {
  const { reloj, repo, banco, comandos } = await montar();
  reloj.fijar('2026-11-28T18:00:00Z');
  const a = desdeCaixa(200, '2026-11-28');
  await banco.recibir([{ seq: 1, idExterno: a.idExterno, eliminado: false, mov: a }]);
  await banco.procesar();
  const dic = await comandos.periodoActual();
  const m = (await repo.movimientos({ periodId: dic.id })).find((x) => x.externalRef === a.idExterno);
  assert.equal(m.nota, 'Adelanto de sueldo (Caixa)');
  assert.equal(m.localDate, '2026-11-28');
  assert.equal(m.categoryId, 'nomina');
});

test('una reconstrucción sin datos del banco no cuenta: cuando llegan, el mes se rehace bien', async () => {
  const { reloj, comandos, banco, repo } = await montar('2026-12-02T12:00:00Z', { ciclo: false });
  await comandos.configurarCiclo({ activo: true });
  await banco.config.fijarAdelanto([ISPB_CAIXA]);
  // pasarela sin datos (p. ej. AUTH_401): bandeja vacía
  assert.equal(await banco.asegurarMesDesdeBanco(), null);
  // a mano: el botón con la bandeja vacía tampoco la da por hecha
  await banco.reconstruirMes();
  assert.equal((await repo.estadoBanco()).reconstruidoConDatos, undefined);
  // llegan los datos
  reloj.fijar('2026-12-10T12:00:00Z');
  const llegan = [desdeCaixa(200, '2026-11-25'), deCliente(700, '2026-12-05')];
  await banco.recibir(llegan.map((m, i) => ({ seq: i + 1, idExterno: m.idExterno, eliminado: false, mov: m })));
  const r = await banco.asegurarMesDesdeBanco();
  assert.equal(r.ok, true);
  assert.equal(r.inicio, '2026-11-25');
  const dic = await comandos.periodoActual();
  assert.equal(dic.inicio, '2026-11-25');
  assert.equal(dic.ingresoTotal, u(900));
  assert.deepEqual(dic.techos, { ESENCIALES: u(450), INVERSION: u(225), RESERVA: u(135), RECOMPENSAS: u(90) });
  assert.equal(await banco.asegurarMesDesdeBanco(), null);
});

test('D20: en un mes sin sueldo la meta es lo que entra, repartida 50/25/15/10', async () => {
  const { comandos } = await montar('2026-12-09T12:00:00Z');
  const ajustes = await comandos.configurarCiclo({ activo: true, mesesSinSueldo: ['12', '01'] });
  assert.deepEqual(ajustes.mesesSinSueldo, ['12', '01']);
  const r = await comandos.registrarIngreso({ importeCents: u(200) });
  assert.deepEqual(r.deMeta, { ESENCIALES: u(100), INVERSION: u(50), RESERVA: u(30), RECOMPENSAS: u(20) });
});
