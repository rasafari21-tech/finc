/**
 * La sonda de la Fase 4 escribe al repositorio. Lo único que importa de verdad
 * es que no se cuele un dato: estos tests lo comprueban con datos ficticios.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  acumularForma, ordenarForma, fechasDelItem, resumir,
  instantaneaIds, comparar, cadencia, huella, paraPublicar,
} from '../herramientas/sonda.js';

const CUENTA_CORRIENTE = { id: 'acc-ficticia-1', type: 'BANK', subtype: 'CHECKING_ACCOUNT' };
const CUENTA_TARJETA = { id: 'acc-ficticia-2', type: 'CREDIT', subtype: 'CREDIT_CARD' };

const pixEnviado = {
  id: 'tx-1',
  description: 'Pix enviado Fulano Ficticio',
  amount: -45.9,
  date: '2026-11-03T12:00:00.000Z',
  type: 'DEBIT',
  status: 'POSTED',
  category: 'Transfer - PIX',
  paymentData: {
    paymentMethod: 'PIX',
    receiver: { name: 'Fulano Ficticio', documentNumber: { type: 'CPF', value: '000.000.000-00' }, pixKey: 'fulano@ejemplo.invalid' },
  },
};

const compraPendiente = {
  id: 'tx-2',
  description: 'PADARIA FICTICIA',
  amount: 12.5,
  date: '2026-11-20T00:00:00.000Z',
  type: 'DEBIT',
  status: 'PENDING',
  creditCardMetadata: { installmentNumber: 1, totalInstallments: 3, purchaseDate: '2026-11-20' },
};

const porCuenta = () => [
  { cuenta: CUENTA_CORRIENTE, transacciones: [structuredClone(pixEnviado)] },
  { cuenta: CUENTA_TARJETA, transacciones: [structuredClone(compraPendiente)] },
];

test('la forma no conserva importes, descripciones, nombres, documentos ni claves Pix', () => {
  const forma = ordenarForma(acumularForma({ results: [pixEnviado, compraPendiente] }));
  const texto = JSON.stringify(forma);

  for (const secreto of ['Fulano', 'PADARIA', '45.9', '12.5', '000.000.000-00', 'fulano@ejemplo.invalid', 'tx-1']) {
    assert.ok(!texto.includes(secreto), `se filtró «${secreto}»`);
  }
  assert.deepEqual(forma['results[].amount'].tipos, ['number']);
  assert.deepEqual(forma['results[].paymentData.receiver.pixKey'].tipos, ['string']);
});

test('la forma sí conserva las enumeraciones del proveedor', () => {
  const forma = acumularForma({ results: [pixEnviado, compraPendiente] });
  assert.deepEqual(forma['results[].status'].valores.sort(), ['PENDING', 'POSTED']);
  assert.deepEqual(forma['results[].paymentData.paymentMethod'].valores, ['PIX']);
  assert.deepEqual(forma['results[].paymentData.receiver.documentNumber.type'].valores, ['CPF']);
});

test('del item solo salen las fechas', () => {
  const f = fechasDelItem({ id: 'item-1', status: 'UPDATED', lastUpdatedAt: '2026-11-21T05:00:00Z', consentExpiresAt: null, connector: { name: 'X' } });
  assert.deepEqual(f, { lastUpdatedAt: '2026-11-21T05:00:00Z', consentExpiresAt: null });
});

test('el resumen cuenta sin guardar cifras', () => {
  const r = resumir(porCuenta());
  assert.equal(r.transacciones, 2);
  assert.equal(r.conClavePix, 1);
  assert.equal(r.conDocumentoContraparte, 1);
  assert.equal(r.enCuotas, 1);
  assert.equal(r.porEstado.PENDING, 1);
  assert.deepEqual(r.signoPorTipoCuentaYTipo['BANK/CHECKING_ACCOUNT · DEBIT'], { negativo: 1 });
  assert.deepEqual(r.signoPorTipoCuentaYTipo['CREDIT/CREDIT_CARD · DEBIT'], { positivo: 1 });
  assert.equal(r.mesMasAntiguo, '2026-11');
  assert.ok(!JSON.stringify(r).includes('45.9'));
});

test('la instantánea local guarda ids opacos, no los del proveedor', () => {
  const ids = instantaneaIds(porCuenta());
  assert.ok(!Object.keys(ids).includes('tx-1'));
  assert.ok(!JSON.stringify(ids).includes('PADARIA'));
});

test('detecta PENDING → POSTED con el mismo id', () => {
  const antes = instantaneaIds(porCuenta());
  const despues = porCuenta();
  despues[1].transacciones[0].status = 'POSTED';
  despues[1].transacciones[0].creditCardMetadata.billId = 'bill-1';

  const c = comparar(antes, instantaneaIds(despues));
  assert.equal(c.pendienteAConfirmado, 1);
  assert.equal(c.ganaronFactura, 1);
  assert.equal(c.nuevos, 0);
  assert.equal(c.reemitidos, 0);
});

test('detecta una transacción reemitida con id nuevo', () => {
  const antes = instantaneaIds(porCuenta());
  const despues = porCuenta();
  despues[0].transacciones[0].id = 'tx-1-reemitida';

  const c = comparar(antes, instantaneaIds(despues));
  assert.equal(c.desaparecidos, 1);
  assert.equal(c.nuevos, 1);
  assert.equal(c.reemitidos, 1);
});

test('la huella ignora mayúsculas y espacios de la descripción', () => {
  const a = huella({ amount: 10, date: '2026-11-01T03:00:00Z', description: 'Uber  Trip' }, 'c');
  const b = huella({ amount: 10, date: '2026-11-01T09:00:00Z', description: 'uber trip ' }, 'c');
  assert.equal(a, b);
});

test('la cadencia se mide entre refrescos distintos', () => {
  const c = cadencia([
    { itemLastUpdatedAt: '2026-11-20T05:00:00Z' },
    { itemLastUpdatedAt: '2026-11-20T05:00:00Z' },
    { itemLastUpdatedAt: '2026-11-21T05:30:00Z' },
    { itemLastUpdatedAt: null },
  ]);
  assert.deepEqual(c, { refrescosObservados: 2, intervalosHoras: [24.5] });
});

test('el modo público cambia conteos por presencia y quita el total', () => {
  const informe = {
    llamadas: [{ ruta: 'POST /auth', http: 200 }],
    item: { estado: 'UPDATED', fechas: { lastUpdatedAt: '2026-12-09T09:10:00Z' } },
    cambiosDesdeLaEjecucionAnterior: { nuevos: 7, reemitidos: 0 },
    resumen: resumir(porCuenta()),
    forma: { transacciones: { 'results[].category': { tipos: ['string'], valores: ['Eating out'] }, 'results[].status': { tipos: ['string'], valores: ['POSTED'] } } },
  };
  const p = paraPublicar(informe);
  assert.equal(p.forma.transacciones['results[].category'].valores, undefined);
  assert.deepEqual(p.forma.transacciones['results[].status'].valores, ['POSTED']);
  const texto = JSON.stringify(p);

  assert.equal(p.modo, 'publico');
  assert.equal(p.resumen.transacciones, undefined);
  assert.equal(p.resumen.hayTransacciones, true);
  assert.equal(p.resumen.conClavePix, true);
  assert.equal(p.resumen.pendientesConFactura, false);
  assert.deepEqual(p.resumen.porEstado, { POSTED: true, PENDING: true });
  assert.deepEqual(p.cambiosDesdeLaEjecucionAnterior, { nuevos: true, reemitidos: false });
  assert.equal(p.item.fechas.lastUpdatedAt, '2026-12-09T09:10:00Z');
  assert.ok(!/":\s*[1-9]\d*[,\n}]/.test(texto.replace(/"http":\s*\d+/g, '')), 'quedó algún conteo numérico');
});
