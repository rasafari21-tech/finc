/**
 * Adaptador de Pluggy (uso personal vía Meu Pluggy).
 *
 * El único archivo que conoce la API de Pluggy. Todo lo que hay aquí se
 * contrastó con la conexión real en la Fase 4 (docs/banco/DISEÑO.md §9):
 *
 * - `GET /transactions` responde 410: se usa `GET /v2/transactions` con cursor
 *   `next`; no acepta `pageSize` ni `from`.
 * - `GET /items` (listar) no existe para Meu Pluggy: el itemId es configuración.
 * - El sentido sale de `type` (DEBIT/CREDIT), nunca del signo de `amount`.
 * - Los aportes a Caixinha llegan como `RESGATE_APLIC_FINANCEIRA` igual que los
 *   rescates: aquí solo se marcan como `inversion`; distinguirlos es tarea de
 *   las reglas del iPhone (sentido + descripción).
 */

import { ErrorProveedor, huellaDe } from '../proveedor.js';
import { fechaLocal } from '../../../src/dominio/periodo.js';
import { parsearCentavos } from '../../../src/dominio/dinero.js';

export const API_PLUGGY = 'https://api.pluggy.ai';
export const ZONA_BANCO = 'America/Sao_Paulo';

/** Margen antes de que caduque la apiKey (vive ~2 h). */
const VIDA_API_KEY_MS = 100 * 60_000;
const MAX_PAGINAS = 500;

const METODO_POR_OPERACION = {
  PIX: 'pix',
  CARTAO: 'tarjeta',
  TED: 'ted',
  DOC: 'ted',
  TEF: 'ted',
  BOLETO: 'boleto',
  RESGATE_APLIC_FINANCEIRA: 'inversion',
  APLICACAO_FINANCEIRA: 'inversion',
};

const METODO_POR_PAGO = { PIX: 'pix', TED: 'ted', DOC: 'ted', TEF: 'ted', BOLETO: 'boleto' };

/** Estado del item de Pluggy → estado neutro de la conexión. */
export function estadoNeutro(item) {
  const s = item?.status;
  if (s === 'UPDATED') return 'ACTIVA';
  if (s === 'UPDATING') return 'ACTUALIZANDO';
  if (s === 'LOGIN_ERROR' || s === 'WAITING_USER_INPUT' || s === 'WAITING_USER_ACTION') return 'REQUIERE_AUTORIZACION';
  return 'ERROR';
}

function parte(p) {
  if (!p || typeof p !== 'object') return null;
  const doc = p.documentNumber ?? {};
  return {
    nombre: p.name ?? null,
    documento: doc.value ?? null,
    tipoDocumento: doc.type ?? null,
    banco: p.routingNumberISPB ?? p.routingNumber ?? null,
    agencia: p.branchNumber ?? null,
    cuenta: p.accountNumber ?? null,
  };
}

/**
 * Transacción de Pluggy → MovimientoBancario (contrato neutro).
 * Lo que Pluggy no da queda en null: aquí no se infiere nada.
 */
export async function normalizar(tx, cuenta) {
  const tipoCuenta = cuenta.type === 'CREDIT' ? 'tarjeta' : 'corriente';
  const sentido = tx.type === 'CREDIT' ? 'credito' : 'debito';
  const ts = Date.parse(tx.date);
  const localDate = Number.isFinite(ts) ? fechaLocal(ts, ZONA_BANCO) : '';
  const importeCents = Math.abs(parsearCentavos(Number(tx.amount)) ?? 0);
  const descripcion = String(tx.description ?? tx.descriptionRaw ?? '');

  const pago = tx.paymentData ?? null;
  const pagador = parte(pago?.payer);
  const receptor = parte(pago?.receiver);
  // La contraparte es «el otro»: quien recibe si sale dinero, quien paga si entra.
  const contraparte = sentido === 'debito' ? receptor : pagador;
  const titular = sentido === 'debito' ? pagador : receptor;

  const operacion = tx.operationType ?? null;
  const metodo = METODO_POR_OPERACION[operacion] ?? METODO_POR_PAGO[pago?.paymentMethod] ?? (tipoCuenta === 'tarjeta' ? 'tarjeta' : 'otro');

  const meta = tx.creditCardMetadata ?? null;
  const tarjeta = meta
    ? {
        facturaId: meta.billId ?? null,
        cuota: meta.installmentNumber ?? null,
        totalCuotas: meta.totalInstallments ?? null,
        fechaCompra: meta.purchaseDate ? String(meta.purchaseDate).slice(0, 10) : null,
      }
    : null;

  const merchant = tx.merchant ?? null;
  const comercio = merchant
    ? { nombre: merchant.businessName ?? merchant.name ?? null, cnpj: merchant.cnpj ?? null, cnae: merchant.cnae ?? null, categoria: merchant.category ?? null }
    : null;

  return {
    idExterno: `pluggy:${tx.id}`,
    proveedor: 'pluggy',
    cuentaId: String(cuenta.id),
    tipoCuenta,
    sentido,
    importeCents,
    fechaISO: tx.date ?? null,
    localDate,
    estado: tx.status === 'PENDING' ? 'pendiente' : 'confirmado',
    descripcion,
    metodo,
    operacion,
    contraparte,
    titular,
    comercio,
    tarjeta,
    categoriaProveedor: tx.category ?? null,
    huella: await huellaDe({ cuentaId: String(cuenta.id), importeCents, localDate, descripcion }),
    eliminado: false,
  };
}

/**
 * @param {Object} opciones
 * @param {string} opciones.clientId
 * @param {string} opciones.clientSecret
 * @param {string} opciones.itemId
 * @param {typeof fetch} [opciones.fetch]
 * @param {() => number} [opciones.ahora]
 * @returns {import('../proveedor.js').Proveedor}
 */
export function crearProveedorPluggy({ clientId, clientSecret, itemId, fetch: f = globalThis.fetch, ahora = Date.now, base = API_PLUGGY }) {
  if (!clientId || !clientSecret || !itemId) throw new ErrorProveedor('CONFIG_INCOMPLETA');

  let apiKey = null;
  let caduca = 0;

  async function autenticar() {
    if (apiKey && ahora() < caduca) return apiKey;
    let res;
    try {
      res = await f(`${base}/auth`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: clientId.trim(), clientSecret: clientSecret.trim() }),
      });
    } catch {
      throw new ErrorProveedor('RED');
    }
    if (!res.ok) {
      const cuerpo = await res.json().catch(() => ({}));
      throw new ErrorProveedor(`AUTH_${res.status}`, cuerpo?.codeDescription ?? null);
    }
    const { apiKey: k } = await res.json();
    if (!k) throw new ErrorProveedor('AUTH_SIN_API_KEY');
    apiKey = k;
    caduca = ahora() + VIDA_API_KEY_MS;
    return apiKey;
  }

  async function get(ruta) {
    const k = await autenticar();
    let res;
    try {
      res = await f(`${base}${ruta}`, { headers: { 'X-API-KEY': k } });
    } catch {
      throw new ErrorProveedor('RED');
    }
    if (res.status === 401 || res.status === 403) {
      apiKey = null; // caducó antes de tiempo: la siguiente llamada se reautentica
    }
    if (!res.ok) {
      const cuerpo = await res.json().catch(() => ({}));
      throw new ErrorProveedor(`HTTP_${res.status}`, cuerpo?.codeDescription ?? null);
    }
    return res.json();
  }

  const item = encodeURIComponent(itemId.trim());

  return {
    nombre: 'pluggy',

    async estadoConexion() {
      const it = await get(`/items/${item}`);
      return {
        estado: estadoNeutro(it),
        ultimoRefresco: it.lastUpdatedAt ?? null,
        proximoRefresco: it.nextAutoSyncAt ?? null,
        consentimientoCaduca: it.consentExpiresAt ?? null,
        errorCodigo: it.error?.code ?? (it.executionStatus && it.executionStatus !== 'SUCCESS' ? it.executionStatus : null),
      };
    },

    /**
     * Dinero real en Nubank: saldo de la cuenta, deuda de la tarjeta y lo que
     * hay en Caixinhas (cada aporte es un CDB; se suman sus saldos).
     */
    async saldos() {
      const cuentas = (await get(`/accounts?itemId=${item}`)).results ?? [];
      const cents = (n) => parsearCentavos(Number(n ?? 0)) ?? 0;
      const cuentaCents = cuentas.filter((c) => c.type === 'BANK').reduce((t, c) => t + cents(c.balance), 0);
      const tarjetaCents = cuentas.filter((c) => c.type === 'CREDIT').reduce((t, c) => t + Math.abs(cents(c.balance)), 0);
      let caixinhasCents = null;
      try {
        const inv = (await get(`/investments?itemId=${item}&pageSize=500`)).results ?? [];
        caixinhasCents = inv.reduce((t, i) => t + cents(i.balance), 0);
      } catch {
        caixinhasCents = null; // sin permiso de inversiones: se muestra solo la cuenta
      }
      const fecha = cuentas.map((c) => c.updatedAt).filter(Boolean).sort().pop() ?? null;
      return { cuentaCents, tarjetaCents, caixinhasCents, fecha };
    },

    async movimientos() {
      const cuentas = (await get(`/accounts?itemId=${item}`)).results ?? [];
      const salida = [];
      for (const cuenta of cuentas) {
        const id = encodeURIComponent(cuenta.id);
        let ruta = `/v2/transactions?accountId=${id}`;
        for (let pagina = 0; ruta; pagina++) {
          if (pagina >= MAX_PAGINAS) throw new ErrorProveedor('PAGINACION_SIN_FIN');
          const r = await get(ruta);
          for (const tx of r.results ?? []) salida.push(await normalizar(tx, cuenta));
          const next = r.next;
          ruta = !next ? null : String(next).startsWith('http') ? String(next).replace(base, '') : `/v2/transactions?accountId=${id}&cursor=${encodeURIComponent(next)}`;
        }
      }
      return salida;
    },
  };
}
