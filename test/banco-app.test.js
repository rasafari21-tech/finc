/**
 * De la bandeja al libro (Fase 7b): comandos reales de FINC sobre el motor en
 * memoria, con datos ficticios en el contrato neutro MovimientoBancario.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { crearMotorMemoria } from '../src/datos/motor-memoria.js';
import { crearBovedaInerte } from '../src/datos/boveda.js';
import { crearRepo } from '../src/datos/repo.js';
import { crearComandos } from '../src/app/comandos.js';
import { crearBanco } from '../src/app/banco.js';
import { relojFalso } from '../src/app/reloj.js';

const u = (n) => n * 100;
const CNPJ_MERCADO = '22.222.222/0001-22';
const CNPJ_EMPRESA = '11.111.111/0001-11';
const CPF_AMIGO = '000.000.002-72';
const ISPB_OTRO = '00000001';

let contador = 0;
function mov(extra = {}) {
  contador += 1;
  const localDate = extra.localDate ?? '2026-12-05';
  return {
    idExterno: extra.idExterno ?? `pluggy:t${contador}`,
    proveedor: 'pluggy',
    cuentaId: 'acc-1',
    tipoCuenta: 'corriente',
    sentido: 'debito',
    importeCents: u(50),
    fechaISO: `${localDate}T15:00:00.000Z`,
    localDate,
    estado: 'confirmado',
    descripcion: 'Compra',
    metodo: 'pix',
    operacion: 'PIX',
    contraparte: null,
    titular: null,
    comercio: null,
    tarjeta: null,
    categoriaProveedor: null,
    huella: (extra.idExterno ?? `h${contador}`).padEnd(64, '0').slice(0, 64),
    eliminado: false,
    ...extra,
  };
}

const supermercado = (extra = {}) => mov({ descripcion: 'Super Ficticio', comercio: { nombre: 'Super Ficticio', cnpj: CNPJ_MERCADO, cnae: '4711302', categoria: null }, contraparte: { nombre: 'Super Ficticio', documento: CNPJ_MERCADO, tipoDocumento: 'CNPJ', banco: ISPB_OTRO }, ...extra });
const pixAmigo = (extra = {}) => mov({ descripcion: 'Pix enviado', contraparte: { nombre: 'Amigo', documento: CPF_AMIGO, tipoDocumento: 'CPF', banco: ISPB_OTRO, cuenta: '2222' }, ...extra });
const pixRecibido = (extra = {}) => mov({ sentido: 'credito', descripcion: 'Pix recebido', contraparte: { nombre: 'Cliente', documento: CPF_AMIGO, tipoDocumento: 'CPF', banco: ISPB_OTRO, cuenta: '2222' }, ...extra });
const aporte = (reales, extra = {}) => mov({ descripcion: 'Aplicação RDB', metodo: 'inversion', operacion: 'RESGATE_APLIC_FINANCEIRA', importeCents: u(reales), ...extra });
const rescate = (reales, extra = {}) => mov({ sentido: 'credito', descripcion: 'Resgate RDB', metodo: 'inversion', operacion: 'RESGATE_APLIC_FINANCEIRA', importeCents: u(reales), ...extra });

const entrada = (m, seq = 1) => ({ seq, idExterno: m.idExterno, eliminado: false, mov: m });

async function montar({ fecha = '2026-12-10T12:00:00Z', ingreso = u(2000), config } = {}) {
  const reloj = relojFalso(fecha, 'UTC');
  const motor = await crearMotorMemoria({ persistir: false }).abrir();
  const repo = crearRepo(motor, crearBovedaInerte());
  const comandos = crearComandos(repo, reloj);
  await comandos.arrancar();
  if (ingreso) await comandos.configurarIngresoNormal(ingreso);
  if (config) await repo.guardarEstadoBanco({ config });
  const banco = crearBanco(repo, comandos, reloj);
  const importar = async (...movs) => {
    await banco.recibir(movs.map((m, i) => entrada(m, i + 1)));
    return banco.procesar();
  };
  return { reloj, repo, comandos, banco, importar };
}

// =========================================================================
// Entrada automática al libro
// =========================================================================

test('supermercado por CNAE: entra solo a Esenciales, con enlace al banco', async () => {
  const { repo, comandos, importar } = await montar();
  const m = supermercado();
  const r = await importar(m);
  assert.deepEqual(r, { contabilizado: 1 });

  const periodo = await comandos.periodoActual();
  assert.equal(periodo.totales.ESENCIALES, u(50));
  const reg = await repo.bancoRegistro(m.idExterno);
  const libro = (await repo.movimientos({ periodId: periodo.id })).find((x) => x.id === reg.movementId);
  assert.equal(libro.origen, 'nubank');
  assert.equal(libro.externalRef, m.idExterno);
  assert.equal(libro.categoryId, 'mercado');
  assert.equal(libro.localDate, '2026-12-05');
});

test('recibir y procesar dos veces lo mismo no duplica el efecto', async () => {
  const { banco, comandos, importar } = await montar();
  const m = supermercado();
  await importar(m);
  await banco.recibir([entrada(m, 1), entrada(m, 1)]);
  await banco.procesar();
  await importar(m);
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, u(50));
});

test('Pix recibido de un tercero: ingreso informal a Esenciales (D5, D19, D20)', async () => {
  const { comandos, importar } = await montar();
  const antes = await comandos.periodoActual();
  await importar(pixRecibido({ importeCents: u(100) }));
  const despues = await comandos.periodoActual();
  assert.equal(despues.ingresoTotal - antes.ingresoTotal, u(100));
  assert.equal(despues.techos.ESENCIALES - antes.techos.ESENCIALES, u(100));
  assert.equal(despues.techos.RESERVA, antes.techos.RESERVA);
  assert.equal(despues.techos.INVERSION, antes.techos.INVERSION);
});

test('transferencia a una cuenta habilitada: interna, el libro no cambia (D9)', async () => {
  const { comandos, importar, repo } = await montar({ config: { propios: { cuentas: [{ banco: ISPB_OTRO, cuenta: '2222' }] } } });
  const antes = await comandos.periodoActual();
  const m = pixAmigo();
  await importar(m, pixRecibido());
  const despues = await comandos.periodoActual();
  assert.deepEqual(despues.totales, antes.totales);
  assert.equal(despues.ingresoTotal, antes.ingresoTotal);
  assert.equal((await repo.bancoRegistro(m.idExterno)).estado, 'interno');
});

// =========================================================================
// Pendientes: FINC pregunta
// =========================================================================

test('Pix a una persona sin regla: pendiente; respondes y «recuerdas» para la próxima', async () => {
  const { banco, comandos, importar, repo } = await montar({ config: { salidasSinReglaAEsenciales: false } });
  const m1 = pixAmigo({ importeCents: u(30) });
  await importar(m1);
  assert.equal((await banco.pendientes()).length, 1);

  const r = await banco.resolver(m1.idExterno, { accion: 'gasto', bucket: 'RECOMPENSAS', categoryId: 'ocio', recordar: 'contraparte' });
  assert.equal(r.ok, true);
  // Recompensas usa destinos: sin uno propio va a «Otro» con la categoría y la persona como texto.
  const libro = (await repo.movimientos({ periodId: (await comandos.periodoActual()).id })).find((x) => x.id === r.registro.movementId);
  assert.equal(libro.destinoId, 'otro-recompensa');
  assert.equal(libro.destinoTexto, 'Ocio y salidas: Amigo');
  assert.ok(r.regla);
  assert.equal((await comandos.periodoActual()).totales.RECOMPENSAS, u(30));

  // El siguiente Pix a la misma persona ya no pregunta.
  await importar(pixAmigo({ importeCents: u(20) }));
  assert.equal((await banco.pendientes()).length, 0);
  assert.equal((await comandos.periodoActual()).totales.RECOMPENSAS, u(50));
});

test('«recordar» reaplica la regla nueva a los pendientes que ya esperaban', async () => {
  const { banco, importar } = await montar({ config: { salidasSinReglaAEsenciales: false } });
  const a = pixAmigo({ importeCents: u(10) });
  const b = pixAmigo({ importeCents: u(12) });
  await importar(a, b);
  assert.equal((await banco.pendientes()).length, 2);
  const r = await banco.resolver(a.idExterno, { accion: 'gasto', bucket: 'ESENCIALES', categoryId: 'transporte', recordar: 'contraparte' });
  assert.equal(r.aplicadaA, 1);
  assert.equal((await banco.pendientes()).length, 0);
});

test('una regla núcleo que pide confirmación deja el movimiento pendiente (D3)', async () => {
  const config = { reglas: [{ id: 'U-regalos', cuando: { op: 'descripcionContiene', args: ['loja de presentes'] }, entonces: { accion: 'gasto', bucket: 'ESENCIALES', categoryId: 'regalo' } }] };
  const { banco, comandos, importar } = await montar({ config });
  const m = mov({ descripcion: 'Loja de Presentes', metodo: 'tarjeta' });
  await importar(m);
  const [p] = await banco.pendientes();
  assert.equal(p.idExterno, m.idExterno);
  assert.equal(p.veredicto.tipo, 'FORCE');
  assert.equal(p.veredicto.ruleId, 'R-01');
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, 0);

  const r = await banco.resolver(m.idExterno, { accion: 'gasto', bucket: 'ESENCIALES', categoryId: 'regalo', aceptaForzado: true });
  assert.equal(r.ok, true);
  assert.equal((await comandos.periodoActual()).totales.RECOMPENSAS, u(50));
});

test('descartar un pendiente: no entra al libro y no vuelve', async () => {
  const { banco, importar, comandos } = await montar();
  const m = pixAmigo();
  await importar(m);
  await banco.resolver(m.idExterno, { accion: 'descartar' });
  await importar(m);
  assert.equal((await banco.pendientes()).length, 0);
  assert.equal((await comandos.periodoActual()).totales.RECOMPENSAS, 0);
});

// =========================================================================
// Caixinha (D4, D11)
// =========================================================================

test('rescate: FINC pregunta; «lo repondré» abre recordatorio y el aporte siguiente lo salda sin gastar techo', async () => {
  const { banco, comandos, importar } = await montar();
  const r = rescate(100, { localDate: '2026-12-03' });
  await importar(r);
  const [p] = await banco.pendientes();
  assert.equal(p.motivo, 'DECLARAR_RESCATE');
  assert.deepEqual(p.opciones.map((o) => o.bucket), ['INVERSION', 'RESERVA', 'RECOMPENSAS']);
  assert.equal((await banco.resolver(r.idExterno, { accion: 'rescate', reponer: true })).ok, true);
  let res = await banco.resumen();
  assert.equal(res.deudaCents, u(100));
  assert.match(res.reposicion.texto, /R\$100/);

  const antes = await comandos.periodoActual();
  await importar(aporte(100, { localDate: '2026-12-06' }));
  const despues = await comandos.periodoActual();
  assert.deepEqual(despues.totales, antes.totales);
  res = await banco.resumen();
  assert.equal(res.deudaCents, 0);
  assert.equal(res.reposicion, null);
});

test('aporte que coincide con lo que apuntaste en FINC: se enlaza, no se duplica', async () => {
  const { comandos, repo, importar } = await montar();
  const manual = await comandos.registrarGasto({ bucket: 'INVERSION', destinoId: 'cachinha', importeCents: u(200), ts: Date.parse('2026-12-05T10:00:00Z') });
  assert.equal(manual.ok, true);
  const antes = await comandos.periodoActual();
  const a = aporte(200, { localDate: '2026-12-05' });
  await importar(a);
  assert.deepEqual((await comandos.periodoActual()).totales, antes.totales);
  const reg = await repo.bancoRegistro(a.idExterno);
  assert.equal(reg.estado, 'conciliado');
  assert.equal(reg.movementId, manual.movimiento.id);
});

test('aporte sin pista en el banco: FINC deduce la Caixinha por tu orden de llenado (Reserva primero)', async () => {
  const { banco, comandos, repo, importar } = await montar();
  const a = aporte(80);
  await importar(a);
  assert.equal((await banco.pendientes()).length, 0);
  const reg = await repo.bancoRegistro(a.idExterno);
  assert.equal(reg.estado, 'contabilizado');
  assert.deepEqual(reg.caixinha, { bucket: 'RESERVA', destinoId: 'cachinha', regla: 'FALTA_EN_META' });
  assert.equal((await comandos.periodoActual()).totales.RESERVA, u(80));
});

test('aporte del importe exacto de una meta: va a esa Caixinha (500 = 25 % de 2000 → Inversión)', async () => {
  const { comandos, repo, importar } = await montar();
  const a = aporte(500);
  await importar(a);
  const reg = await repo.bancoRegistro(a.idExterno);
  assert.equal(reg.caixinha.bucket, 'INVERSION');
  assert.equal((await comandos.periodoActual()).totales.INVERSION, u(500));
});

test('aporte que completa lo que falta: Reserva llena, el siguiente va a Inversión', async () => {
  const { comandos, repo, importar } = await montar();
  const a1 = aporte(250, { localDate: '2026-12-03' });
  const a2 = aporte(50, { localDate: '2026-12-04' }); // a Reserva le faltan justo 50
  const a3 = aporte(40, { localDate: '2026-12-05' }); // Reserva completa → Inversión
  await importar(a1);
  await importar(a2);
  await importar(a3);
  assert.equal((await repo.bancoRegistro(a2.idExterno)).caixinha.regla, 'COMPLETA_META');
  assert.equal((await repo.bancoRegistro(a3.idExterno)).caixinha.bucket, 'INVERSION');
  const p = await comandos.periodoActual();
  assert.equal(p.totales.RESERVA, u(300));
  assert.equal(p.totales.INVERSION, u(40));
});

test('aporte sin metas ni margen en ningún techo: FINC pregunta', async () => {
  const { banco, comandos, importar } = await montar({ ingreso: 0 });
  const a = aporte(5000);
  await importar(a);
  const [p] = await banco.pendientes();
  assert.equal(p.motivo, 'ELEGIR_CAIXINHA');
  assert.deepEqual(p.opciones.map((o) => `${o.bucket}/${o.destinoId}`), ['INVERSION/cachinha', 'RESERVA/cachinha', 'RECOMPENSAS/plan-hotel']);
  assert.equal((await comandos.periodoActual()).totales.RESERVA, 0);
});

test('D19: un aporte que supera lo disponible en su Caixinha toma lo que falta de Esenciales', async () => {
  const { comandos, repo, importar } = await montar();
  // Reserva: techo 300 (15 % de 2000), meta 300. Un aporte de 350 → 50 de Esenciales.
  const antes = await comandos.periodoActual();
  const a = aporte(350);
  await importar(a);
  const p = await comandos.periodoActual();
  assert.equal((await repo.bancoRegistro(a.idExterno)).caixinha.bucket, 'RESERVA');
  assert.equal(p.totales.RESERVA, u(350));
  assert.equal(p.techos.RESERVA - antes.techos.RESERVA, u(50));
  assert.equal(antes.techos.ESENCIALES - p.techos.ESENCIALES, u(50));
  assert.equal(p.techos.RESERVA - p.totales.RESERVA, 0, 'Reserva queda completa, sin rojo');
});

test('D19: ingresos de 100 o más son ingreso base (llenan metas); menos de 100, informal', async () => {
  const { comandos, importar } = await montar({ ingreso: 0 });
  await comandos.configurarCiclo({ activo: true, metaCents: u(900) });
  const antes = await comandos.periodoActual();
  await importar(pixRecibido({ importeCents: u(100) }));
  let p = await comandos.periodoActual();
  assert.equal(p.techos.RESERVA - antes.techos.RESERVA, u(100), 'base: primero Reserva');
  await importar(pixRecibido({ importeCents: u(40) }));
  const q = await comandos.periodoActual();
  assert.equal(q.techos.ESENCIALES - p.techos.ESENCIALES, u(40));
  assert.equal(q.techos.RESERVA, p.techos.RESERVA);
});

test('aporte que repone en parte: solo el resto va a una Caixinha', async () => {
  const { banco, comandos, repo, importar } = await montar();
  const r = rescate(30, { localDate: '2026-12-02' });
  await importar(r);
  await banco.resolver(r.idExterno, { accion: 'rescate', reponer: true });
  const a = aporte(100, { localDate: '2026-12-04' });
  await importar(a);
  const reg = await repo.bancoRegistro(a.idExterno);
  assert.equal(reg.reposicionCents, u(30));
  assert.equal(reg.restoCents, u(70));
  assert.equal((await comandos.periodoActual()).totales.RESERVA, u(70));
});

test('rescate «lo uso para Reserva»: suma ese dinero al techo de Reserva sin abrir deuda', async () => {
  const { banco, comandos, repo, importar } = await montar();
  const r = rescate(70, { localDate: '2026-12-02' });
  await importar(r);
  const antes = await comandos.periodoActual();
  const hecho = await banco.resolver(r.idExterno, { accion: 'rescate', uso: 'RESERVA' });
  assert.equal(hecho.ok, true);
  const despues = await comandos.periodoActual();
  assert.equal(despues.techos.RESERVA - antes.techos.RESERVA, u(70));
  assert.equal(despues.techos.ESENCIALES, antes.techos.ESENCIALES);
  assert.equal((await banco.resumen()).deudaCents, 0);
  assert.equal((await repo.bancoRegistro(r.idExterno)).estado, 'contabilizado');
});

test('D18/D19/D23: los rescates anteriores al 11/12 van solos a Esenciales; los de después se declaran', async () => {
  const { banco, comandos, repo, importar } = await montar();
  await banco.asegurarConfiguracion({ emparejado: true });
  const e = await repo.estadoBanco();
  assert.equal(e.rescatesDesdePeriodo, '2027-01');
  const r = rescate(50, { localDate: '2026-12-04' });
  const antesE = (await comandos.periodoActual()).techos.ESENCIALES;
  await importar(r);
  assert.equal((await repo.bancoRegistro(r.idExterno)).motivo, 'RESCATE_ESTE_MES_A_ESENCIALES');
  assert.equal((await banco.pendientes()).length, 0);
  assert.equal((await banco.resumen()).deudaCents, 0);
  assert.equal((await comandos.periodoActual()).techos.ESENCIALES - antesE, u(50));
  // D23: desde el 11/12 vuelve a preguntarse.
  const r2 = rescate(20, { localDate: '2026-12-12' });
  await importar(r2);
  assert.equal((await repo.bancoRegistro(r2.idExterno)).motivo, 'DECLARAR_RESCATE');
});

test('SESI va solo a Esenciales como comida diaria', async () => {
  const { comandos, repo, importar } = await montar();
  const s = mov({ descripcion: 'Compra no débito|SESI DR SC', metodo: 'tarjeta', operacion: 'CARTAO', importeCents: 1100 });
  await importar(s);
  const reg = await repo.bancoRegistro(s.idExterno);
  assert.equal(reg.estado, 'contabilizado');
  assert.equal(reg.clasificacion.categoryId, 'alimentacion');
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, 1100);
});

test('Pix a una persona sin nombre en Pluggy: se pregunta y la nota lleva el nombre de la descripción', async () => {
  const { banco, importar } = await montar({ config: { salidasSinReglaAEsenciales: false } });
  const p = mov({ descripcion: 'Transferência enviada pelo Pix|Daimy Pom', contraparte: { nombre: null, documento: '***.123.456-**', tipoDocumento: 'CPF', banco: ISPB_OTRO } });
  await importar(p);
  const [pend] = await banco.pendientes();
  assert.equal(pend.motivo, 'SIN_REGLA');
  const { quienEs } = await import('../src/dominio/banco/clasificar.js');
  assert.equal(quienEs(pend.mov), 'Daimy Pom');
});

test('la reconstrucción automática v5 se ejecuta una sola vez', async () => {
  const { banco, repo, comandos, importar } = await montar();
  await comandos.configurarCiclo({ activo: true });
  await importar(supermercado());
  await repo.guardarEstadoBanco({ reconstruidoPeriodo: (await comandos.periodoActual()).id, reconstruidoConDatos: true });
  assert.ok(await banco.asegurarMesDesdeBanco()); // versión 1 guardada → rehace
  assert.equal((await repo.estadoBanco()).reconstruccionVersion, 5);
  assert.equal(await banco.asegurarMesDesdeBanco(), null);
});

// =========================================================================
// Nómina (D5), fechas (D8, D13)
// =========================================================================

test('nómina del pagador registrado: se concilia con el ingreso normal, no se suma', async () => {
  const { comandos, repo, importar } = await montar({ config: { pagadoresNomina: [CNPJ_EMPRESA] } });
  const antes = await comandos.periodoActual();
  const sueldo = mov({ sentido: 'credito', descripcion: 'Salário', importeCents: u(2000), contraparte: { nombre: 'Empresa', documento: CNPJ_EMPRESA, tipoDocumento: 'CNPJ' } });
  await importar(sueldo);
  const despues = await comandos.periodoActual();
  assert.equal(despues.ingresoTotal, antes.ingresoTotal);
  assert.equal((await repo.bancoRegistro(sueldo.idExterno)).estado, 'conciliado');
});

test('nómina con importe distinto al ingreso normal: pendiente', async () => {
  const { banco, importar } = await montar({ config: { pagadoresNomina: [CNPJ_EMPRESA] } });
  await importar(mov({ sentido: 'credito', descripcion: 'Salário', importeCents: u(2100), contraparte: { documento: CNPJ_EMPRESA, tipoDocumento: 'CNPJ' } }));
  assert.equal((await banco.pendientes())[0].motivo, 'NOMINA_IMPORTE_DISTINTO');
});

test('lo anterior al inicio de la importación es historial y no toca los techos (D13)', async () => {
  const { banco, comandos, repo, importar } = await montar();
  const viejo = supermercado({ localDate: '2026-08-10' });
  await importar(viejo);
  assert.equal((await repo.bancoRegistro(viejo.idExterno)).estado, 'historico');
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, 0);
  assert.equal((await banco.resumen()).importarDesde, '2026-12-01');
});

test('llega tarde un movimiento de un mes ya cerrado: se anota en el abierto con su fecha real (D8)', async () => {
  const { reloj, repo, comandos, importar } = await montar({ fecha: '2026-11-20T12:00:00Z' });
  await importar(pixAmigo({ localDate: '2026-11-15', importeCents: u(1) })); // fija el inicio en noviembre
  reloj.fijar('2026-12-02T12:00:00Z');
  await comandos.asegurarPeriodos();
  const tarde = supermercado({ localDate: '2026-11-30' });
  await importar(tarde);
  const reg = await repo.bancoRegistro(tarde.idExterno);
  assert.equal(reg.estado, 'contabilizado');
  const dic = await comandos.periodoActual();
  assert.equal(dic.id, '2026-12');
  assert.equal(dic.totales.ESENCIALES, u(50));
  const libro = (await repo.movimientos({ periodId: '2026-12' })).find((m) => m.id === reg.movementId);
  assert.equal(libro.fechaReal, '2026-11-30');
  assert.match(libro.nota, /Corresponde al 30\/11/);
});

// =========================================================================
// Edición manual, cambios y eliminaciones del banco
// =========================================================================

test('tu corrección manual manda: el banco cambia el importe y se abre conflicto, el libro no se toca', async () => {
  const { banco, comandos, repo, importar } = await montar();
  const m = supermercado({ importeCents: u(50) });
  await importar(m);
  const reg = await repo.bancoRegistro(m.idExterno);
  const ed = await comandos.editarMovimiento(reg.movementId, { importeCents: u(45), confirmado: true });
  assert.equal(ed.ok, true);
  const trasEditar = await repo.bancoRegistro(m.idExterno);
  assert.equal(trasEditar.movementId, ed.movimiento.id);
  assert.equal(trasEditar.editadoManual, true);

  await banco.recibir([entrada({ ...m, importeCents: u(52) }, 2)]);
  await banco.procesar();
  assert.equal((await repo.bancoRegistro(m.idExterno)).estado, 'conflicto');
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, u(45));
});

test('anular un importado: queda descartado y la sincronización no lo reimporta', async () => {
  const { comandos, repo, importar } = await montar();
  const m = supermercado();
  await importar(m);
  const reg = await repo.bancoRegistro(m.idExterno);
  await comandos.anularMovimiento(reg.movementId);
  assert.equal((await repo.bancoRegistro(m.idExterno)).estado, 'descartado');
  await importar(m);
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, 0);
});

test('pendiente → confirmado en el banco: el libro no cambia', async () => {
  const { banco, comandos, repo, importar } = await montar();
  const m = supermercado({ estado: 'pendiente' });
  await importar(m);
  await banco.recibir([entrada({ ...m, estado: 'confirmado' }, 2)]);
  await banco.procesar();
  const reg = await repo.bancoRegistro(m.idExterno);
  assert.equal(reg.estado, 'contabilizado');
  assert.equal(reg.motivo, 'ESTADO_ACTUALIZADO');
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, u(50));
});

test('el banco corrige el importe de algo no editado: el libro se actualiza', async () => {
  const { banco, comandos, importar } = await montar();
  const m = supermercado({ importeCents: u(50) });
  await importar(m);
  await banco.recibir([entrada({ ...m, importeCents: u(55) }, 2)]);
  await banco.procesar();
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, u(55));
});

test('el banco elimina un movimiento del mes abierto: se anula en el libro', async () => {
  const { banco, comandos, repo, importar } = await montar();
  const m = supermercado();
  await importar(m);
  await banco.recibir([{ seq: 2, idExterno: m.idExterno, eliminado: true, mov: null }]);
  assert.equal((await repo.bancoRegistro(m.idExterno)).estado, 'eliminado');
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, 0);
});

test('el banco reemite con otro id un movimiento que estaba pendiente: posible duplicado', async () => {
  const { banco, comandos, importar } = await montar();
  const m = supermercado({ huella: 'x'.repeat(64), estado: 'pendiente' });
  await importar(m);
  await importar({ ...m, idExterno: 'pluggy:reemitido', estado: 'confirmado' });
  const [p] = await banco.pendientes();
  assert.equal(p.motivo, 'POSIBLE_DUPLICADO');
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, u(50));
});

test('dos compras iguales confirmadas el mismo día (ids distintos): cuentan las dos', async () => {
  const { banco, comandos, importar } = await montar();
  const m = supermercado({ huella: 'y'.repeat(64) });
  await importar(m);
  await importar({ ...m, idExterno: 'pluggy:segundo-cafe' });
  assert.equal((await banco.pendientes()).length, 0);
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, u(100));
});

// =========================================================================
// Regresión contable: importar no cambia cómo calcula FINC
// =========================================================================

test('un mes importado deja techos y totales idénticos al mismo mes tecleado a mano', async () => {
  const config = { reglas: [{ id: 'U-amigo', cuando: { op: 'documentoContraparteEn', args: [CPF_AMIGO] }, entonces: { accion: 'gasto', bucket: 'RECOMPENSAS', categoryId: 'ocio' } }] };

  const manual = await montar();
  const g1 = await manual.comandos.registrarGasto({ bucket: 'ESENCIALES', categoryId: 'mercado', importeCents: u(87), ts: Date.parse('2026-12-03T15:00:00Z') });
  const g2 = await manual.comandos.registrarGasto({ bucket: 'RECOMPENSAS', destinoId: 'otro-recompensa', destinoTexto: 'Ocio', importeCents: u(25), ts: Date.parse('2026-12-04T15:00:00Z') });
  const i1 = await manual.comandos.registrarIngreso({ importeCents: u(300), ts: Date.parse('2026-12-05T15:00:00Z') });
  assert.ok(g1.ok && g2.ok && i1.ok, 'el lado manual debe registrarse entero');

  const importado = await montar({ config });
  await importado.importar(
    supermercado({ importeCents: u(87), localDate: '2026-12-03' }),
    pixAmigo({ importeCents: u(25), localDate: '2026-12-04' }),
    mov({ sentido: 'credito', descripcion: 'Pix recebido', importeCents: u(300), localDate: '2026-12-05', contraparte: { nombre: 'Cliente', documento: '000.000.003-53', tipoDocumento: 'CPF' } }),
  );

  const a = await manual.comandos.periodoActual();
  const b = await importado.comandos.periodoActual();
  assert.deepEqual(b.techos, a.techos);
  assert.deepEqual(b.totales, a.totales);
  assert.equal(b.ingresoTotal, a.ingresoTotal);

  const ra = await manual.comandos.recalcularPeriodo(a.id);
  const rb = await importado.comandos.recalcularPeriodo(b.id);
  assert.deepEqual(rb.totales, ra.totales);
});

// =========================================================================
// Conflictos y configuración desde Ajustes
// =========================================================================

test('conflicto: «mantener lo mío» deja el libro como estaba', async () => {
  const { banco, comandos, repo, importar } = await montar();
  const m = supermercado({ importeCents: u(50) });
  await importar(m);
  const reg = await repo.bancoRegistro(m.idExterno);
  await comandos.editarMovimiento(reg.movementId, { importeCents: u(45), confirmado: true });
  await banco.recibir([entrada({ ...m, importeCents: u(52) }, 2)]);
  await banco.resolver(m.idExterno, { accion: 'mantener' });
  assert.equal((await repo.bancoRegistro(m.idExterno)).estado, 'contabilizado');
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, u(45));
});

test('conflicto: «usar lo del banco» aplica su importe', async () => {
  const { banco, comandos, repo, importar } = await montar();
  const m = supermercado({ importeCents: u(50) });
  await importar(m);
  const reg = await repo.bancoRegistro(m.idExterno);
  await comandos.editarMovimiento(reg.movementId, { importeCents: u(45), confirmado: true });
  await banco.recibir([entrada({ ...m, importeCents: u(52) }, 2)]);
  const r = await banco.resolver(m.idExterno, { accion: 'usar-banco' });
  assert.equal(r.ok, true);
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, u(52));
});

test('Ajustes: habilitar una cuenta propia cambia la clasificación de lo que llegue', async () => {
  const { banco, importar, repo } = await montar();
  await banco.config.agregarCuenta({ banco: ISPB_OTRO, titular: 'Amigo' });
  const m = pixAmigo();
  await importar(m);
  assert.equal((await repo.bancoRegistro(m.idExterno)).estado, 'interno');
  await banco.config.quitarCuenta(0);
  assert.deepEqual((await banco.config.leer()).propios.cuentas, []);
});

test('Ajustes: quitar Plan de hotel de Caixinha lo saca de las opciones del aporte', async () => {
  const { banco, importar } = await montar({ ingreso: 0 });
  await banco.config.alternarCaixinha('RECOMPENSAS', 'plan-hotel');
  await importar(aporte(5000));
  const [p] = await banco.pendientes();
  assert.deepEqual(p.opciones.map((o) => o.bucket), ['INVERSION', 'RESERVA']);
});

// =========================================================================
// Lo que ya apuntaste a mano (no contar dos veces)
// =========================================================================

test('el banco trae algo que ya apuntaste a mano: pregunta y no cuenta dos veces', async () => {
  const { banco, comandos, repo, importar } = await montar();
  const manual = await comandos.registrarGasto({ bucket: 'ESENCIALES', categoryId: 'mercado', importeCents: u(50), ts: Date.parse('2026-12-04T10:00:00Z') });
  const m = supermercado({ localDate: '2026-12-05' });
  await importar(m);
  const [p] = await banco.pendientes();
  assert.equal(p.motivo, 'POSIBLE_MANUAL');
  assert.deepEqual(p.candidatos, [manual.movimiento.id]);
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, u(50));

  const r = await banco.resolver(m.idExterno, { accion: 'es-el-mismo', movementId: manual.movimiento.id });
  assert.equal(r.ok, true);
  assert.equal((await repo.bancoRegistro(m.idExterno)).estado, 'conciliado');
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, u(50));
});

test('«no, son distintos»: entra como un movimiento más y no vuelve a preguntar', async () => {
  const { banco, comandos, importar } = await montar();
  await comandos.registrarGasto({ bucket: 'ESENCIALES', categoryId: 'mercado', importeCents: u(50), ts: Date.parse('2026-12-04T10:00:00Z') });
  const m = supermercado({ localDate: '2026-12-05' });
  await importar(m);
  await banco.resolver(m.idExterno, { accion: 'son-distintos' });
  assert.equal((await banco.pendientes()).length, 0);
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, u(100));
});

test('importe distinto o fecha lejana: no pregunta', async () => {
  const { banco, comandos, importar } = await montar();
  await comandos.registrarGasto({ bucket: 'ESENCIALES', categoryId: 'mercado', importeCents: u(49), ts: Date.parse('2026-12-05T10:00:00Z') });
  await comandos.registrarGasto({ bucket: 'ESENCIALES', categoryId: 'mercado', importeCents: u(50), ts: Date.parse('2026-12-01T10:00:00Z') });
  await importar(supermercado({ localDate: '2026-12-05' }));
  assert.equal((await banco.pendientes()).length, 0);
});

test('lo importado antes de esta comprobación se revisa una vez: si era lo manual, se quita la copia', async () => {
  const { banco, comandos, repo, importar } = await montar();
  const m = supermercado({ localDate: '2026-12-05' });
  await importar(m); // entra sin nada manual
  const reg = await repo.bancoRegistro(m.idExterno);
  await repo.guardarBanco({ ...reg, revisadoManual: undefined }); // como si viniera de una versión anterior
  const manual = await comandos.registrarGasto({ bucket: 'ESENCIALES', categoryId: 'mercado', importeCents: u(50), ts: Date.parse('2026-12-05T09:00:00Z') });
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, u(100));

  await banco.procesar();
  const [p] = await banco.pendientes();
  assert.equal(p.motivo, 'DUPLICADO_DE_MANUAL');
  await banco.resolver(m.idExterno, { accion: 'es-el-mismo', movementId: manual.movimiento.id });
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, u(50));

  await banco.procesar(); // no vuelve a preguntar
  assert.equal((await banco.pendientes()).length, 0);
});

test('Pix recibido que ya apuntaste como ingreso a mano: pregunta', async () => {
  const { banco, comandos, importar } = await montar();
  await comandos.registrarIngreso({ importeCents: u(100), ts: Date.parse('2026-12-05T10:00:00Z') });
  await importar(pixRecibido({ importeCents: u(100), localDate: '2026-12-05' }));
  assert.equal((await banco.pendientes())[0].motivo, 'POSIBLE_MANUAL');
});

test('D21: una salida sin regla entra sola en Esenciales («Otros»), sin preguntar', async () => {
  const { banco, comandos, importar } = await montar();
  await importar(pixAmigo({ importeCents: u(30) }));
  assert.equal((await banco.pendientes()).length, 0);
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, u(30));
});

test('D21: Esenciales «libres» queda exactamente en el saldo real de la cuenta, y el ajuste se rehace sin acumularse', async () => {
  const { banco, comandos, repo, importar } = await montar();
  await importar(supermercado());
  await repo.guardarEstadoBanco({ saldos: { cuentaCents: 8528, caixinhasCents: 173200, tarjetaCents: 0 } });
  await banco.ajustarAlBanco();
  let p = await comandos.periodoActual();
  assert.equal(p.techos.ESENCIALES - p.totales.ESENCIALES, 8528);
  // Otro gasto y otro saldo: vuelve a cuadrar, con un solo ajuste.
  await importar(supermercado({ importeCents: u(10) }));
  await repo.guardarEstadoBanco({ saldos: { cuentaCents: 7528 } });
  await banco.ajustarAlBanco();
  p = await comandos.periodoActual();
  assert.equal(p.techos.ESENCIALES - p.totales.ESENCIALES, 7528);
  const ajustes = (await repo.asignaciones(p.id)).filter((a) => a.motivo === 'ajuste-banco');
  assert.equal(ajustes.length, 1);
  // Los demás techos no se tocan.
  assert.equal(p.techos.INVERSION, u(500));
});

test('D22: aporte apuntado a mano en Inversión con la meta ya llena: al confirmarlo Nubank, sale de Esenciales y no queda en rojo', async () => {
  const { comandos, repo, importar } = await montar();
  // Inversión: techo 500 (25 % de 2000). Se llena entera.
  await comandos.registrarGasto({ bucket: 'INVERSION', destinoId: 'cachinha', importeCents: u(500), ts: Date.parse('2026-12-03T12:00:00Z') });
  const manual = await comandos.registrarGasto({ bucket: 'INVERSION', destinoId: 'cachinha', importeCents: u(76), ts: Date.parse('2026-12-04T12:00:00Z'), confirmado: true });
  assert.equal(manual.ok, true);
  const antes = await comandos.periodoActual();
  const a = aporte(76, { localDate: '2026-12-04' });
  await importar(a);
  assert.equal((await repo.bancoRegistro(a.idExterno)).estado, 'conciliado');
  const p = await comandos.periodoActual();
  assert.equal(p.techos.INVERSION - p.totales.INVERSION, 0, 'Inversión completa, sin rojo');
  assert.equal(antes.techos.ESENCIALES - p.techos.ESENCIALES, u(76));
});

// =========================================================================
// Revisión de código (diciembre)
// =========================================================================

test('un movimiento que el banco dejó de devolver y vuelve: entra otra vez en el libro', async () => {
  const { banco, comandos, importar } = await montar();
  const m = supermercado();
  await importar(m);
  await banco.recibir([{ seq: 2, idExterno: m.idExterno, eliminado: true, mov: null }]);
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, 0);
  await banco.recibir([{ seq: 3, idExterno: m.idExterno, eliminado: false, mov: m }]);
  await banco.procesar();
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, u(50));
});

test('deshacer la reconstrucción no se rehace sola en la sincronización siguiente', async () => {
  const { banco, comandos, repo, importar } = await montar();
  await comandos.configurarCiclo({ activo: true });
  await importar(supermercado());
  await repo.guardarEstadoBanco({ reconstruidoPeriodo: null });
  assert.ok(await banco.asegurarMesDesdeBanco());
  assert.equal((await banco.deshacerReconstruccion()).ok, true);
  assert.equal(await banco.asegurarMesDesdeBanco(), null);
});

test('dos procesar a la vez no apuntan el mismo movimiento dos veces', async () => {
  const { banco, comandos } = await montar();
  await banco.recibir([entrada(supermercado(), 1)]);
  await Promise.all([banco.procesar(), banco.procesar(), banco.procesar()]);
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, u(50));
});

test('sin token (tras restaurar una copia) Ajustes no dice «emparejado»', async () => {
  const { banco, repo } = await montar();
  await repo.guardarEstadoBanco({ pasarela: { url: 'https://p.ejemplo', token: null } });
  const r = await banco.resumen();
  assert.equal(r.emparejado, false);
  assert.equal(r.pasarelaUrl, 'https://p.ejemplo');
});

test('la dirección y el token de la pasarela quedan sin sellar para el Service Worker', async () => {
  const { repo } = await montar();
  await repo.guardarEstadoBanco({ pasarela: { url: 'https://p.ejemplo', token: 'tok' } });
  assert.deepEqual(await repo.motor.obtener('settings', 'pasarelaSw'), { key: 'pasarelaSw', url: 'https://p.ejemplo', token: 'tok' });
  await repo.guardarEstadoBanco({ pasarela: { url: 'https://p.ejemplo', token: null } });
  assert.equal(await repo.motor.obtener('settings', 'pasarelaSw'), null);
});

test('enlace con un apunte manual: editarlo mantiene el enlace; borrarlo devuelve el del banco a la bandeja', async () => {
  const { banco, comandos, repo, importar } = await montar();
  const manual = await comandos.registrarGasto({ bucket: 'ESENCIALES', categoryId: 'mercado', importeCents: u(50), ts: Date.parse('2026-12-04T10:00:00Z') });
  const m = supermercado();
  await importar(m);
  await banco.resolver(m.idExterno, { accion: 'es-el-mismo', movementId: manual.movimiento.id });
  const editado = await comandos.editarMovimiento(manual.movimiento.id, { nota: 'super' });
  assert.equal(editado.ok, true);
  assert.equal((await repo.bancoRegistro(m.idExterno)).movementId, editado.movimiento.id);
  await comandos.anularMovimiento(editado.movimiento.id);
  assert.equal((await repo.bancoRegistro(m.idExterno)).estado, 'nuevo');
  await banco.procesar();
  assert.equal((await comandos.periodoActual()).totales.ESENCIALES, u(50));
});

test('D21: un gasto apuntado a mano después del último refresco de Nubank no se borra con el ajuste al saldo', async () => {
  const { banco, comandos, repo, reloj } = await montar();
  await repo.guardarEstadoBanco({ saldos: { cuentaCents: 10000, fecha: '2026-12-10T10:00:00Z' } });
  await banco.ajustarAlBanco();
  let p = await comandos.periodoActual();
  assert.equal(p.techos.ESENCIALES - p.totales.ESENCIALES, 10000);
  // A las 12:00 (después del refresco de las 10:00) apuntas 30 a mano.
  await comandos.registrarGasto({ bucket: 'ESENCIALES', categoryId: 'mercado', importeCents: 3000, ts: Date.parse('2026-12-10T12:00:00Z') });
  await banco.ajustarAlBanco();
  p = await comandos.periodoActual();
  assert.equal(p.techos.ESENCIALES - p.totales.ESENCIALES, 7000);
  assert.ok(reloj);
});

test('un fallo sin código guarda un detalle técnico para diagnosticarlo', async () => {
  const { crearPasarela } = await import('../src/app/pasarela.js');
  const { repo, banco, reloj } = await montar();
  const { generarParDispositivo } = await import('../src/datos/cifrado-banco.js');
  const par = await generarParDispositivo();
  await repo.guardarDispositivoBanco({ privada: par.privada, publicaJwk: par.publicaJwk });
  await repo.guardarEstadoBanco({ pasarela: { url: 'https://p.ejemplo', token: 'tok' } });
  const p = crearPasarela({ repo, banco, reloj, fetch: async () => new Response('{"emparejado":true}', { status: 200 }) });
  const bancoRoto = banco;
  const original = bancoRoto.procesar;
  bancoRoto.procesar = async () => { throw new TypeError('algo raro'); };
  const r = await p.sincronizar();
  bancoRoto.procesar = original;
  assert.equal(r.ok, false);
  const err = (await repo.estadoBanco()).ultimoError;
  assert.equal(err.codigo, 'ERROR');
  assert.match(err.detalle, /TypeError: algo raro/);
});

test('D23: un rescate desde el 11/12 se pregunta; «era de Reserva y lo gasté» no abre deuda ni crea ingreso', async () => {
  const { banco, comandos, repo, importar } = await montar();
  await banco.asegurarConfiguracion({ emparejado: true });
  const r = rescate(60, { localDate: '2026-12-15' });
  const antes = await comandos.periodoActual();
  await importar(r);
  const [p] = await banco.pendientes();
  assert.equal(p.motivo, 'DECLARAR_RESCATE');
  assert.equal((await banco.resolver(r.idExterno, { accion: 'rescate', origen: 'RESERVA' })).ok, true);
  const reg = await repo.bancoRegistro(r.idExterno);
  assert.equal(reg.motivo, 'RESCATE_GASTADO');
  assert.equal(reg.origen, 'RESERVA');
  const despues = await comandos.periodoActual();
  assert.equal(despues.ingresoTotal, antes.ingresoTotal);
  assert.equal((await banco.resumen()).deudaCents, 0);
});

test('D23: un rescate posterior al 11/12 que ya entró solo en Esenciales vuelve a Pendientes', async () => {
  const { banco, comandos, repo, importar } = await montar();
  // Estado anterior a D23: D18 activo para el mes siguiente.
  await repo.guardarEstadoBanco({ rescatesDesdePeriodo: '2027-01', rescatesD23: undefined });
  const viejo = rescate(30, { localDate: '2026-12-05' });
  const nuevo = rescate(40, { localDate: '2026-12-16' });
  await importar(viejo, nuevo);
  assert.equal((await repo.bancoRegistro(nuevo.idExterno)).motivo, 'RESCATE_ESTE_MES_A_ESENCIALES');
  const ingresoAntes = (await comandos.periodoActual()).ingresoTotal;
  await banco.asegurarConfiguracion({ emparejado: true });
  assert.equal((await repo.bancoRegistro(viejo.idExterno)).motivo, 'RESCATE_ESTE_MES_A_ESENCIALES');
  const pend = await banco.pendientes();
  assert.deepEqual(pend.map((x) => x.idExterno), [nuevo.idExterno]);
  assert.equal((await comandos.periodoActual()).ingresoTotal, ingresoAntes - u(40));
});
