/**
 * Caixinha: rescates que abren una reposición y aportes que la saldan
 * (decisiones D4 y D11). Datos ficticios.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  registrarRescate, saldarConAporte, resolverAporte, totalPendiente, recordatorio, abiertas,
} from '../src/dominio/banco/reposiciones.js';
import { CAIXINHA_POR_DEFECTO } from '../src/dominio/banco/propios.js';

const u = (n) => n * 100;
const rescate = (id, fecha, reales) => ({ idExterno: id, localDate: fecha, importeCents: u(reales) });
const aporte = (id, fecha, reales) => ({ idExterno: id, localDate: fecha, importeCents: u(reales) });

test('un rescate abre una deuda por su importe', () => {
  const d = registrarRescate([], rescate('r1', '2026-11-10', 100));
  assert.equal(totalPendiente(d), u(100));
  assert.equal(recordatorio(d).texto, 'Debes reponer R$100 en la Caixinha (desde el 10/11).');
});

test('registrar el mismo rescate dos veces no duplica la deuda', () => {
  let d = registrarRescate([], rescate('r1', '2026-11-10', 100));
  d = registrarRescate(d, rescate('r1', '2026-11-10', 100));
  assert.equal(totalPendiente(d), u(100));
});

test('un aporte salda primero la deuda: esa parte no es gasto nuevo', () => {
  const d = registrarRescate([], rescate('r1', '2026-11-10', 100));
  const s = saldarConAporte(d, aporte('a1', '2026-11-15', 100));
  assert.equal(s.reposicionCents, u(100));
  assert.equal(s.restoCents, 0);
  assert.equal(totalPendiente(s.deudas), 0);
  assert.equal(recordatorio(s.deudas), null);
});

test('aporte mayor que la deuda: repone y el resto es aporte nuevo', () => {
  const d = registrarRescate([], rescate('r1', '2026-11-10', 100));
  const s = saldarConAporte(d, aporte('a1', '2026-11-15', 250));
  assert.equal(s.reposicionCents, u(100));
  assert.equal(s.restoCents, u(150));
});

test('aporte menor que la deuda: repone en parte y el recordatorio sigue', () => {
  const d = registrarRescate([], rescate('r1', '2026-11-10', 100));
  const s = saldarConAporte(d, aporte('a1', '2026-11-15', 40));
  assert.equal(s.reposicionCents, u(40));
  assert.equal(totalPendiente(s.deudas), u(60));
  assert.match(recordatorio(s.deudas).texto, /R\$60/);
});

test('varias deudas se saldan de la más antigua a la más reciente', () => {
  let d = registrarRescate([], rescate('r2', '2026-11-20', 50));
  d = registrarRescate(d, rescate('r1', '2026-11-05', 30));
  const s = saldarConAporte(d, aporte('a1', '2026-11-25', 40));
  assert.deepEqual(s.abonos, [{ deudaId: 'r1', cents: u(30) }, { deudaId: 'r2', cents: u(10) }]);
  assert.equal(totalPendiente(s.deudas), u(40));
});

test('un aporte anterior al rescate no lo repone', () => {
  const d = registrarRescate([], rescate('r1', '2026-11-10', 100));
  const s = saldarConAporte(d, aporte('a0', '2026-11-01', 100));
  assert.equal(s.reposicionCents, 0);
  assert.equal(s.restoCents, u(100));
  assert.equal(totalPendiente(s.deudas), u(100));
});

test('aplicar el mismo aporte dos veces no salda dos veces', () => {
  const d = registrarRescate([], rescate('r1', '2026-11-10', 100));
  const una = saldarConAporte(d, aporte('a1', '2026-11-15', 60));
  const dos = saldarConAporte(una.deudas, aporte('a1', '2026-11-15', 60));
  assert.equal(totalPendiente(dos.deudas), u(40));
  assert.equal(dos.reposicionCents, u(60));
  assert.equal(dos.restoCents, 0);
});

// --- resolver el resto de un aporte ---------------------------------------

const manual = (id, bucket, destinoId, reales, fecha, extra = {}) => ({ id, tipo: 'gasto', origen: 'manual', bucket, destinoId, importeCents: u(reales), localDate: fecha, ...extra });

test('todo el aporte era reposición: resultado «reposicion»', () => {
  const d = registrarRescate([], rescate('r1', '2026-11-10', 100));
  const r = resolverAporte({ aporte: aporte('a1', '2026-11-15', 100), deudas: d, destinosCaixinha: CAIXINHA_POR_DEFECTO });
  assert.equal(r.resultado.tipo, 'reposicion');
});

test('el resto coincide con un aporte que apuntaste en FINC: se enlaza, no se duplica', () => {
  const manuales = [manual('m1', 'INVERSION', 'cachinha', 200, '2026-11-14'), manual('m2', 'ESENCIALES', null, 200, '2026-11-14')];
  const r = resolverAporte({ aporte: aporte('a1', '2026-11-15', 200), deudas: [], manuales, destinosCaixinha: CAIXINHA_POR_DEFECTO });
  assert.deepEqual(r.resultado, { tipo: 'enlazar', movementId: 'm1', bucket: 'INVERSION', destinoId: 'cachinha' });
});

test('plan de hotel también es un destino en Caixinha', () => {
  const manuales = [manual('m1', 'RECOMPENSAS', 'plan-hotel', 80, '2026-11-15')];
  const r = resolverAporte({ aporte: aporte('a1', '2026-11-16', 80), deudas: [], manuales, destinosCaixinha: CAIXINHA_POR_DEFECTO });
  assert.equal(r.resultado.tipo, 'enlazar');
});

test('sin coincidencia: pendiente con tus destinos en Caixinha como opciones', () => {
  const r = resolverAporte({ aporte: aporte('a1', '2026-11-15', 200), deudas: [], manuales: [], destinosCaixinha: CAIXINHA_POR_DEFECTO });
  assert.equal(r.resultado.tipo, 'pendiente');
  assert.equal(r.resultado.motivo, 'ELEGIR_CAIXINHA');
  assert.deepEqual(r.resultado.opciones, CAIXINHA_POR_DEFECTO);
});

test('dos candidatos iguales: pendiente, no se elige uno al azar', () => {
  const manuales = [manual('m1', 'INVERSION', 'cachinha', 200, '2026-11-14'), manual('m2', 'RESERVA', 'cachinha', 200, '2026-11-15')];
  const r = resolverAporte({ aporte: aporte('a1', '2026-11-15', 200), deudas: [], manuales, destinosCaixinha: CAIXINHA_POR_DEFECTO });
  assert.equal(r.resultado.motivo, 'VARIOS_CANDIDATOS');
  assert.deepEqual(r.resultado.candidatos, ['m1', 'm2']);
});

test('no se enlaza con un manual fuera de plazo, ya enlazado o de otro destino', () => {
  const manuales = [
    manual('lejos', 'INVERSION', 'cachinha', 200, '2026-11-01'),
    manual('enlazado', 'INVERSION', 'cachinha', 200, '2026-11-15', { externalRef: 'pluggy:otro' }),
    manual('otro-destino', 'INVERSION', 'otro-inversion', 200, '2026-11-15'),
  ];
  const r = resolverAporte({ aporte: aporte('a1', '2026-11-15', 200), deudas: [], manuales, destinosCaixinha: CAIXINHA_POR_DEFECTO });
  assert.equal(r.resultado.tipo, 'pendiente');
});

test('reposición parcial y el resto enlazado con lo apuntado', () => {
  const d = registrarRescate([], rescate('r1', '2026-11-10', 100));
  const manuales = [manual('m1', 'RESERVA', 'cachinha', 50, '2026-11-15')];
  const r = resolverAporte({ aporte: aporte('a1', '2026-11-15', 150), deudas: d, manuales, destinosCaixinha: CAIXINHA_POR_DEFECTO });
  assert.equal(r.reposicionCents, u(100));
  assert.equal(r.restoCents, u(50));
  assert.equal(r.resultado.movementId, 'm1');
  assert.equal(abiertas(r.deudas).length, 0);
});

test('los destinos de Caixinha salen de tu configuración, no de una lista fija', () => {
  const soloReserva = [{ bucket: 'RESERVA', destinoId: 'cachinha' }];
  const manuales = [manual('m1', 'INVERSION', 'cachinha', 200, '2026-11-15')];
  const r = resolverAporte({ aporte: aporte('a1', '2026-11-15', 200), deudas: [], manuales, destinosCaixinha: soloReserva });
  assert.equal(r.resultado.tipo, 'pendiente');
  assert.deepEqual(r.resultado.opciones, soloReserva);
});
