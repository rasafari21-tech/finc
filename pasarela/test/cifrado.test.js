import test from 'node:test';
import assert from 'node:assert/strict';

import { cifrar, descifrar, generarParDispositivo, importarClavePublica } from '../src/cifrado.js';

test('ida y vuelta: solo el dispositivo descifra', async () => {
  const par = await generarParDispositivo();
  const publica = await importarClavePublica(par.publicaJwk);
  const sobre = await cifrar('{"importeCents":4590}', publica, 'pluggy:tx-1');

  assert.match(sobre, /^v1\.[\w-]+\.[\w-]+\.[\w-]+$/);
  assert.ok(!sobre.includes('4590'));
  assert.equal(await descifrar(sobre, par.privada, 'pluggy:tx-1'), '{"importeCents":4590}');
});

test('dos cifrados del mismo texto son distintos (clave efímera e iv nuevos)', async () => {
  const par = await generarParDispositivo();
  const publica = await importarClavePublica(par.publicaJwk);
  assert.notEqual(await cifrar('x', publica, 'a'), await cifrar('x', publica, 'a'));
});

test('un cuerpo movido a otra fila no se descifra (AAD)', async () => {
  const par = await generarParDispositivo();
  const sobre = await cifrar('dato', await importarClavePublica(par.publicaJwk), 'pluggy:tx-1');
  await assert.rejects(descifrar(sobre, par.privada, 'pluggy:tx-2'));
});

test('otro dispositivo no puede descifrar', async () => {
  const a = await generarParDispositivo();
  const b = await generarParDispositivo();
  const sobre = await cifrar('dato', await importarClavePublica(a.publicaJwk), 'id');
  await assert.rejects(descifrar(sobre, b.privada, 'id'));
});

test('un sobre alterado no se descifra', async () => {
  const par = await generarParDispositivo();
  const sobre = await cifrar('dato', await importarClavePublica(par.publicaJwk), 'id');
  const partes = sobre.split('.');
  partes[3] = partes[3].slice(0, -2) + (partes[3].endsWith('A') ? 'BB' : 'AA');
  await assert.rejects(descifrar(partes.join('.'), par.privada, 'id'));
});

test('se rechaza una clave privada enviada como pública', async () => {
  const par = await generarParDispositivo({ extraible: true });
  const privadaJwk = await crypto.subtle.exportKey('jwk', par.privada);
  await assert.rejects(importarClavePublica(privadaJwk), /CLAVE_PUBLICA_INVALIDA/);
  await assert.rejects(importarClavePublica({ kty: 'RSA' }), /CLAVE_PUBLICA_INVALIDA/);
});
