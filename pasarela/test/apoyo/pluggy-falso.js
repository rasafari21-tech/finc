/**
 * Pluggy de mentira con datos ficticios que imitan la FORMA observada en la
 * conexión real (Fase 4): v2 con cursor, Caixinha como RESGATE_APLIC_FINANCEIRA
 * en los dos sentidos, contraparte con documento y sin clave Pix.
 *
 * Ningún dato es real: nombres, documentos, importes y comercios son inventados.
 */

export const CPF_PROPIO = '000.000.001-91';
export const CPF_TERCERO = '000.000.002-72';
export const CNPJ_COMERCIO = '00.000.000/0001-91';

const yo = { name: 'Titular Ficticio', documentNumber: { type: 'CPF', value: CPF_PROPIO }, routingNumberISPB: '18236120', branchNumber: '0001', accountNumber: '1111' };
const otraCuentaMia = { ...yo, routingNumberISPB: '00000000', accountNumber: '9999' };
const tercero = { name: 'Persona Ficticia', documentNumber: { type: 'CPF', value: CPF_TERCERO }, routingNumberISPB: '00000001', branchNumber: '0002', accountNumber: '2222' };
const comercio = { name: 'Mercado Ficticio', documentNumber: { type: 'CNPJ', value: CNPJ_COMERCIO } };

export function transaccionesCorriente() {
  return [
    { id: 'tx-pix-out', description: 'Transferência enviada pelo Pix', amount: -45.9, date: '2026-11-03T15:20:00.000Z', type: 'DEBIT', status: 'POSTED', operationType: 'PIX', category: 'Transfers', paymentData: { paymentMethod: 'PIX', payer: yo, receiver: tercero } },
    { id: 'tx-pix-in', description: 'Transferência recebida pelo Pix', amount: 120, date: '2026-11-04T13:00:00.000Z', type: 'CREDIT', status: 'POSTED', operationType: 'PIX', category: 'Transfers', paymentData: { paymentMethod: 'PIX', payer: tercero, receiver: yo } },
    { id: 'tx-mercado', description: 'Mercado Ficticio', amount: -87.35, date: '2026-11-05T22:10:00.000Z', type: 'DEBIT', status: 'POSTED', operationType: 'PIX', category: 'Groceries', merchant: { businessName: 'Mercado Ficticio LTDA', cnpj: CNPJ_COMERCIO, cnae: '4711302', category: 'Groceries' }, paymentData: { paymentMethod: 'PIX', payer: yo, receiver: comercio } },
    { id: 'tx-debito', description: 'Compra no débito', amount: -19.9, date: '2026-11-06T18:00:00.000Z', type: 'DEBIT', status: 'POSTED', operationType: 'CARTAO', category: 'Shopping' },
    { id: 'tx-aporte', description: 'Aplicação RDB', amount: -200, date: '2026-11-07T12:00:00.000Z', type: 'DEBIT', status: 'POSTED', operationType: 'RESGATE_APLIC_FINANCEIRA', category: 'Investments' },
    { id: 'tx-rescate', description: 'Resgate RDB', amount: 50, date: '2026-11-08T12:00:00.000Z', type: 'CREDIT', status: 'POSTED', operationType: 'RESGATE_APLIC_FINANCEIRA', category: 'Investments', paymentData: { payer: null, receiver: yo } },
    { id: 'tx-propia', description: 'Transferência recebida pelo Pix', amount: 300, date: '2026-11-09T14:00:00.000Z', type: 'CREDIT', status: 'POSTED', operationType: 'PIX', category: 'Same person transfer', paymentData: { paymentMethod: 'PIX', payer: otraCuentaMia, receiver: yo } },
    // 23:30 en São Paulo el 30/11 es 02:30 UTC del 1/12: debe caer en noviembre.
    { id: 'tx-medianoche', description: 'Pix tarde', amount: -10, date: '2026-12-01T02:30:00.000Z', type: 'DEBIT', status: 'POSTED', operationType: 'PIX', category: 'Transfers', paymentData: { paymentMethod: 'PIX', payer: yo, receiver: tercero } },
  ];
}

export function transaccionesTarjeta() {
  return [
    { id: 'tx-cuota', description: 'Loja Ficticia 2/3', amount: 33.33, date: '2026-11-10T16:00:00.000Z', type: 'DEBIT', status: 'PENDING', category: 'Shopping', creditCardMetadata: { installmentNumber: 2, totalInstallments: 3, purchaseDate: '2026-10-10T00:00:00.000Z', totalAmount: 99.99 } },
  ];
}

/**
 * @param {Object} op
 * @param {Object} [op.item]        campos del item que sobrescribir
 * @param {Function} [op.corriente] devuelve las transacciones de la cuenta corriente
 * @param {Function} [op.tarjeta]
 * @param {number} [op.porPagina]   fuerza paginación por cursor
 * @param {string} [op.fallarEn]    ruta que responde 500
 * @param {number} [op.authStatus]
 */
export function crearFetchPluggy(op = {}) {
  const llamadas = [];
  const porPagina = op.porPagina ?? 1000;
  const item = {
    id: 'item-ficticio',
    status: 'UPDATED',
    executionStatus: 'SUCCESS',
    lastUpdatedAt: '2026-12-09T17:35:45.756Z',
    nextAutoSyncAt: '2026-12-10T17:35:45.756Z',
    consentExpiresAt: '2027-12-09T17:35:51.716Z',
    ...(op.item ?? {}),
  };
  const cuentas = [
    { id: 'acc-corriente', type: 'BANK', subtype: 'CHECKING_ACCOUNT', balance: 162.28, updatedAt: '2026-12-09T17:35:45.000Z' },
    { id: 'acc-tarjeta', type: 'CREDIT', subtype: 'CREDIT_CARD', balance: 0, updatedAt: '2026-12-09T17:35:45.000Z' },
  ];
  const datos = { 'acc-corriente': op.corriente ?? transaccionesCorriente, 'acc-tarjeta': op.tarjeta ?? transaccionesTarjeta };

  const resp = (status, cuerpo) => new Response(JSON.stringify(cuerpo), { status, headers: { 'Content-Type': 'application/json' } });

  async function fetchFalso(url, init = {}) {
    const u = new URL(url);
    const ruta = `${init.method ?? 'GET'} ${u.pathname}`;
    llamadas.push(`${ruta}${u.search}`);
    if (op.fallarEn && u.pathname === op.fallarEn) return resp(500, { code: 500, codeDescription: 'INTERNAL' });

    if (ruta === 'POST /auth') {
      if (op.authStatus) return resp(op.authStatus, { code: op.authStatus, codeDescription: 'CLIENT_SECRET_EXPIRED' });
      return resp(200, { apiKey: 'clave-api-ficticia' });
    }
    if (init.headers?.['X-API-KEY'] !== 'clave-api-ficticia') return resp(401, { code: 401 });
    if (ruta === 'GET /items/item-ficticio') return resp(200, item);
    if (ruta === 'GET /accounts') return resp(200, { results: cuentas });
    if (ruta === 'GET /investments') return resp(200, { results: [{ id: 'cdb-1', balance: 1000.5 }, { id: 'cdb-2', balance: 648.57 }, { id: 'cdb-3', balance: 0 }] });
    if (ruta === 'GET /transactions') return resp(410, { code: 410, codeDescription: 'ENDPOINT_DEPRECATED' });
    if (ruta === 'GET /v2/transactions') {
      if (u.searchParams.has('pageSize')) return resp(400, { codeDescription: 'INVALID_PARAMETERS' });
      const todas = datos[u.searchParams.get('accountId')]?.() ?? [];
      const inicio = Number(u.searchParams.get('cursor') ?? 0);
      const pagina = todas.slice(inicio, inicio + porPagina);
      const fin = inicio + porPagina;
      return resp(200, { results: pagina, next: fin < todas.length ? String(fin) : null });
    }
    return resp(404, { code: 404 });
  }

  return { fetch: fetchFalso, llamadas, item };
}
