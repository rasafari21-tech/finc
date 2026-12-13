/**
 * Ciclo horario sobre SQLite real: idempotencia, reanudación tras fallos,
 * cambios de estado y movimientos que desaparecen.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { crearD1 } from './apoyo/d1.js';
import { crearFetchPluggy, transaccionesCorriente, transaccionesTarjeta } from './apoyo/pluggy-falso.js';
import { crearAlmacen } from '../src/almacen.js';
import { crearProveedorPluggy } from '../src/adaptadores/pluggy.js';
import { cifrar, descifrar, generarParDispositivo, importarClavePublica } from '../src/cifrado.js';
import { ejecutarCiclo } from '../src/sincronizar.js';

const AHORA = Date.parse('2026-12-09T18:00:00Z');
const TOTAL = transaccionesCorriente().length + transaccionesTarjeta().length;

async function montar({ emparejar = true } = {}) {
  const db = crearD1();
  const almacen = crearAlmacen(db);
  const par = await generarParDispositivo();
  if (emparejar) await almacen.emparejar({ tokenHash: 'x'.repeat(64), clavePublica: par.publicaJwk, emparejadoEn: AHORA });

  let op = {};
  const ciclo = (opciones = {}) => {
    const falso = crearFetchPluggy(op);
    const proveedor = crearProveedorPluggy({ clientId: 'id', clientSecret: 's', itemId: 'item-ficticio', fetch: falso.fetch });
    return ejecutarCiclo({ almacen, proveedor, cifrar, importarClave: importarClavePublica, ahora: AHORA, ...opciones });
  };
  const configurar = (nuevo) => {
    op = nuevo;
  };
  const filas = () => db.crudo.prepare('SELECT * FROM movimientos ORDER BY seq').all();
  return { db, almacen, par, ciclo, configurar, filas };
}

test('sin dispositivo emparejado no se guarda nada', async () => {
  const { ciclo, filas } = await montar({ emparejar: false });
  assert.equal((await ciclo()).resultado, 'SIN_EMPAREJAR');
  assert.equal(filas().length, 0);
});

test('primera importación: todo entra cifrado y legible solo por el dispositivo', async () => {
  const { ciclo, filas, almacen, par } = await montar();
  const r = await ciclo();
  assert.equal(r.resultado, 'IMPORTADO');
  assert.equal(r.nuevos, TOTAL);

  const f = filas();
  assert.equal(f.length, TOTAL);
  assert.deepEqual(f.map((x) => x.seq), Array.from({ length: TOTAL }, (_, i) => i + 1));
  for (const x of f) {
    assert.ok(!x.cuerpo.includes('Ficticio'), 'el cuerpo debe ir cifrado');
    const mov = JSON.parse(await descifrar(x.cuerpo, par.privada, x.id_externo));
    assert.equal(mov.idExterno, x.id_externo);
  }

  const c = await almacen.conexion();
  assert.equal(c.ultimoRefrescoImportado, '2026-12-09T17:35:45.756Z');
  assert.equal(c.ultimaSyncOk, AHORA);
  assert.equal(c.consentimientoCaduca, '2027-12-09T17:35:51.716Z');
});

test('mismo refresco de Pluggy: la hora siguiente no descarga nada', async () => {
  const { ciclo, filas } = await montar();
  await ciclo();
  const r = await ciclo();
  assert.equal(r.resultado, 'SIN_CAMBIOS');
  assert.equal(filas().length, TOTAL);
});

test('importar tres veces el mismo contenido = una fila por movimiento y el mismo seq', async () => {
  const { ciclo, filas } = await montar();
  await ciclo();
  const antes = filas().map((x) => [x.id_externo, x.seq]);
  const r2 = await ciclo({ forzar: true });
  const r3 = await ciclo({ forzar: true });
  assert.equal(r2.nuevos + r2.actualizados, 0);
  assert.equal(r3.nuevos + r3.actualizados, 0);
  assert.deepEqual(filas().map((x) => [x.id_externo, x.seq]), antes);
});

test('PENDING → POSTED: mismo id, nuevo seq, una sola fila', async () => {
  const { ciclo, filas, configurar } = await montar();
  await ciclo();
  const seqAntes = filas().find((x) => x.id_externo === 'pluggy:tx-cuota').seq;

  configurar({
    item: { lastUpdatedAt: '2026-12-10T17:35:45.756Z' },
    tarjeta: () => transaccionesTarjeta().map((t) => ({ ...t, status: 'POSTED', creditCardMetadata: { ...t.creditCardMetadata, billId: 'bill-1' } })),
  });
  const r = await ciclo();
  assert.equal(r.actualizados, 1);
  assert.equal(r.nuevos, 0);

  const cuota = filas().filter((x) => x.id_externo === 'pluggy:tx-cuota');
  assert.equal(cuota.length, 1);
  assert.ok(cuota[0].seq > seqAntes);
});

test('un movimiento que el banco deja de devolver se marca eliminado (y vuelve si reaparece)', async () => {
  const { ciclo, filas, configurar } = await montar();
  await ciclo();

  configurar({ item: { lastUpdatedAt: '2026-12-10T17:00:00Z' }, corriente: () => transaccionesCorriente().filter((t) => t.id !== 'tx-mercado') });
  const r = await ciclo();
  assert.equal(r.eliminados, 1);
  const fila = filas().find((x) => x.id_externo === 'pluggy:tx-mercado');
  assert.equal(fila.eliminado, 1);
  assert.equal(fila.cuerpo, null);

  configurar({ item: { lastUpdatedAt: '2026-12-11T17:00:00Z' } });
  const r2 = await ciclo();
  assert.equal(r2.actualizados, 1);
  assert.equal(filas().find((x) => x.id_externo === 'pluggy:tx-mercado').eliminado, 0);
});

test('los movimientos más antiguos que la ventana devuelta no se dan por eliminados', async () => {
  const { ciclo, filas, configurar } = await montar();
  await ciclo();
  // El histórico «avanza»: el banco ya no devuelve lo anterior al 5/11.
  configurar({ item: { lastUpdatedAt: '2026-12-10T17:00:00Z' }, corriente: () => transaccionesCorriente().filter((t) => t.date >= '2026-11-05') });
  const r = await ciclo();
  assert.equal(r.eliminados, 0);
  assert.equal(filas().filter((x) => x.eliminado === 1).length, 0);
});

test('una descarga sospechosamente corta no borra nada', async () => {
  const { ciclo, filas, configurar } = await montar();
  await ciclo();
  configurar({ item: { lastUpdatedAt: '2026-12-10T17:00:00Z' }, corriente: () => transaccionesCorriente().filter((t) => ['tx-pix-out', 'tx-medianoche'].includes(t.id)) });
  const r = await ciclo();
  assert.equal(r.descargaSospechosa, true);
  assert.equal(filas().filter((x) => x.eliminado === 1).length, 0);
});

test('fallo a mitad: no se marca el refresco y la hora siguiente lo reintenta sin duplicar', async () => {
  const { ciclo, filas, configurar, almacen } = await montar();
  configurar({ fallarEn: '/v2/transactions' });
  const r = await ciclo();
  assert.equal(r.resultado, 'FALLO');
  assert.equal(r.errorCodigo, 'HTTP_500');
  assert.equal(filas().length, 0);
  assert.equal((await almacen.conexion()).ultimoRefrescoImportado, undefined);

  configurar({});
  const r2 = await ciclo();
  assert.equal(r2.resultado, 'IMPORTADO');
  assert.equal(filas().length, TOTAL);
  assert.equal((await almacen.conexion()).errorCodigo, null);
});

test('consentimiento caducado: se registra y no se importa', async () => {
  const { ciclo, filas, configurar, almacen } = await montar();
  configurar({ item: { status: 'LOGIN_ERROR', error: { code: 'USER_AUTHORIZATION_EXPIRED' } } });
  const r = await ciclo();
  assert.equal(r.resultado, 'REQUIERE_AUTORIZACION');
  assert.equal(r.errorCodigo, 'USER_AUTHORIZATION_EXPIRED');
  assert.equal(filas().length, 0);
  assert.equal((await almacen.conexion()).estado, 'REQUIERE_AUTORIZACION');
});

test('Meu Pluggy actualizando: se espera a la hora siguiente', async () => {
  const { ciclo, filas, configurar } = await montar();
  configurar({ item: { status: 'UPDATING' } });
  assert.equal((await ciclo()).resultado, 'ACTUALIZANDO');
  assert.equal(filas().length, 0);
});

test('credenciales rechazadas: FALLO con AUTH_401 en la conexión', async () => {
  const { ciclo, configurar, almacen } = await montar();
  configurar({ authStatus: 401 });
  const r = await ciclo();
  assert.equal(r.errorCodigo, 'AUTH_401');
  assert.equal((await almacen.conexion()).errorCodigo, 'AUTH_401');
  assert.equal((await almacen.conexion()).errorDetalle, 'CLIENT_SECRET_EXPIRED');
});

test('la bitácora solo guarda códigos y conteos', async () => {
  const { ciclo, almacen } = await montar();
  await ciclo();
  const b = await almacen.bitacora();
  assert.ok(b.length >= 1);
  assert.ok(!JSON.stringify(b).match(/Ficticio|Pix|\d{3}\.\d{3}/));
});

test('desde(): paginación por cursor sin saltos ni repeticiones', async () => {
  const { ciclo, almacen } = await montar();
  await ciclo();
  const vistos = [];
  let cursor = 0;
  for (let i = 0; i < 10; i++) {
    const p = await almacen.desde(cursor, 3);
    vistos.push(...p.movimientos.map((m) => m.seq));
    cursor = p.cursor;
    if (!p.hayMas) break;
  }
  assert.deepEqual(vistos, Array.from({ length: TOTAL }, (_, i) => i + 1));
});

test('aviso (D17/D18): los rescates cuentan como «por decidir» solo desde la fecha que fija la app', async () => {
  const contar = async (rescatesDesde) => {
    const { ciclo, almacen } = await montar();
    await almacen.guardarConfigBanco({ rescatesDesde });
    const { crearClasificador } = await import('../../src/dominio/banco/clasificar.js');
    return (await ciclo({ clasificadorDe: (c) => crearClasificador(c) })).porDecidir;
  };
  const sin = await contar(null);
  const con = await contar('0000-01-01');
  assert.equal(con - sin, 1); // el único rescate de los datos ficticios
  assert.equal(await contar('2027-01-01'), sin);
});

test('dos ciclos a la vez (cron y «Sincronizar ahora»): seq únicos y crecientes', async () => {
  const { almacen, filas } = await montar();
  const cambio = (id) => ({ idExterno: id, firma: 'f' + id, cuentaId: 'c', fechaLocal: '2026-12-01', eliminado: false, cuerpo: 'x' });
  await Promise.all([
    almacen.aplicar([cambio('a1'), cambio('a2'), cambio('a3')]),
    almacen.aplicar([cambio('b1'), cambio('b2'), cambio('a2')]),
  ]);
  const seqs = filas().map((f) => f.seq);
  assert.equal(new Set(seqs).size, seqs.length);
  assert.equal(await almacen.seqActual(), Math.max(...seqs));
});

test('si se empareja otro iPhone a mitad del ciclo, no se guarda nada cifrado para la clave vieja', async () => {
  const { ciclo, filas, almacen } = await montar();
  const otro = await generarParDispositivo();
  const r = await ciclo({
    importarClave: async (jwk) => {
      // justo después de descargar, alguien empareja otro dispositivo
      await almacen.emparejar({ tokenHash: 'y'.repeat(64), clavePublica: otro.publicaJwk, emparejadoEn: AHORA });
      return importarClavePublica(jwk);
    },
  });
  assert.equal(r.resultado, 'DISPOSITIVO_CAMBIADO');
  assert.equal(filas().length, 0);
});
