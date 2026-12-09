#!/usr/bin/env node
/**
 * Sonda de la Fase 4: ¿qué entrega de verdad Meu Pluggy para Nubank?
 *
 * Solo LEE. No crea items, no fuerza actualizaciones, no registra webhooks.
 * Existe para no construir la integración sobre lo que dice una documentación
 * que no hemos podido leer directamente.
 *
 * Lo que sale al repositorio (docs/banco/forma-datos.json) es la FORMA de los
 * datos: rutas de campo, tipos, enumeraciones conocidas y conteos. Ni importes,
 * ni descripciones, ni nombres, ni documentos. Revísalo antes de hacer commit.
 *
 * Lo que necesita recordar entre ejecuciones —para medir cada cuánto refresca
 * Meu Pluggy y si un id cambia al pasar de PENDING a POSTED— va a una carpeta
 * local ignorada por git, y aun así solo con huellas SHA-256, no con datos.
 *
 * Uso (en tu máquina; Node 18+):
 *   PLUGGY_CLIENT_ID=… PLUGGY_CLIENT_SECRET=… PLUGGY_ITEM_ID=… \
 *     node pasarela/herramientas/sonda.js
 *
 * Ejecútalo varias veces a lo largo de dos o tres días: la segunda ejecución en
 * adelante compara con las anteriores.
 *
 * Los endpoints (/auth, /items, /accounts, /v2/transactions, /bills) son los de la
 * API pública de Pluggy. Si alguno no responde como se espera, la sonda no lo
 * disimula: anota el código HTTP y sigue. Eso también es un resultado.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const AQUI = dirname(fileURLToPath(import.meta.url));
const RAIZ = resolve(AQUI, '..', '..');

export const API = 'https://api.pluggy.ai';

/**
 * Campos cuyo VALOR sí se conserva: enumeraciones del proveedor, no datos
 * personales. Cualquier otro campo solo deja su tipo.
 */
export const ENUMERACIONES = new Set([
  'type', 'subtype', 'status', 'executionStatus', 'statusDetail',
  'paymentMethod', 'category', 'currencyCode', 'documentType',
]);

/** En el item, las fechas sí interesan: dicen cada cuánto refresca y cuándo caduca. */
const FECHAS_DEL_ITEM = /At$|Date$/;

const MAX_VALORES_ENUM = 40;

// =========================================================================
// Forma de los datos (puro)
// =========================================================================

function tipoDe(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'lista';
  return typeof v === 'object' ? 'objeto' : typeof v;
}

/**
 * Acumula la forma de `valor` en `forma`, un mapa ruta → { tipos, valores? }.
 * Las listas se aplanan con `[]`: `results[].amount`.
 */
export function acumularForma(valor, forma = {}, ruta = '', clave = '') {
  const t = tipoDe(valor);
  const entrada = (forma[ruta || '(raiz)'] ??= { tipos: [] });
  if (!entrada.tipos.includes(t)) entrada.tipos.push(t);

  if (t === 'objeto') {
    for (const [k, v] of Object.entries(valor)) {
      acumularForma(v, forma, ruta ? `${ruta}.${k}` : k, k);
    }
  } else if (t === 'lista') {
    for (const v of valor) acumularForma(v, forma, `${ruta}[]`, clave);
  } else if (t === 'string' && ENUMERACIONES.has(clave)) {
    entrada.valores ??= [];
    if (!entrada.valores.includes(valor) && entrada.valores.length < MAX_VALORES_ENUM) {
      entrada.valores.push(valor);
    }
  }
  return forma;
}

/** Ordena las rutas para que el JSON sea estable entre ejecuciones. */
export function ordenarForma(forma) {
  return Object.fromEntries(
    Object.keys(forma)
      .sort()
      .map((k) => [k, { ...forma[k], tipos: [...forma[k].tipos].sort(), ...(forma[k].valores ? { valores: [...forma[k].valores].sort() } : {}) }]),
  );
}

/** Fechas del item, que no son datos personales y responden a dos preguntas clave. */
export function fechasDelItem(item) {
  const salida = {};
  for (const [k, v] of Object.entries(item ?? {})) {
    if (FECHAS_DEL_ITEM.test(k) && (typeof v === 'string' || v === null)) salida[k] = v;
  }
  return salida;
}

// =========================================================================
// Resumen de transacciones (puro)
// =========================================================================

/** Huella de una transacción: permite reconocerla sin guardar sus datos. */
export function huella(tx, cuentaId) {
  const desc = String(tx.description ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  const base = [cuentaId, tx.amount, String(tx.date ?? '').slice(0, 10), desc].join('|');
  return createHash('sha256').update(base).digest('hex').slice(0, 32);
}

function idOpaco(id) {
  return createHash('sha256').update(String(id)).digest('hex').slice(0, 32);
}

/** ¿Hay alguna clave `pixKey` con valor en cualquier punto del objeto? */
function tieneClavePix(obj) {
  if (!obj || typeof obj !== 'object') return false;
  for (const [k, v] of Object.entries(obj)) {
    if (/pixkey/i.test(k) && v != null && v !== '') return true;
    if (typeof v === 'object' && tieneClavePix(v)) return true;
  }
  return false;
}

const inc = (o, k) => {
  o[k] = (o[k] ?? 0) + 1;
};

/**
 * Conteos que responden a las preguntas de la Fase 4, sin un solo importe.
 *
 * @param {Array<{cuenta: Object, transacciones: Object[]}>} porCuenta
 */
export function resumir(porCuenta) {
  const r = {
    cuentas: {},
    transacciones: 0,
    porTipoCuentaYTipo: {},
    signoPorTipoCuentaYTipo: {},
    porEstado: {},
    porMetodo: {},
    conMetadatosTarjeta: 0,
    conFactura: 0,
    pendientesConFactura: 0,
    enCuotas: 0,
    cuotasConNumeroMayorQueUno: 0,
    conPagador: 0,
    conReceptor: 0,
    conDocumentoContraparte: 0,
    conClavePix: 0,
    mesMasAntiguo: null,
    mesMasReciente: null,
  };

  for (const { cuenta, transacciones } of porCuenta) {
    const tc = `${cuenta.type ?? '?'}/${cuenta.subtype ?? '?'}`;
    inc(r.cuentas, tc);

    for (const tx of transacciones) {
      r.transacciones += 1;
      const clave = `${tc} · ${tx.type ?? '?'}`;
      inc(r.porTipoCuentaYTipo, clave);
      const signo = typeof tx.amount === 'number' ? (tx.amount < 0 ? 'negativo' : tx.amount > 0 ? 'positivo' : 'cero') : 'no-numero';
      r.signoPorTipoCuentaYTipo[clave] ??= {};
      inc(r.signoPorTipoCuentaYTipo[clave], signo);
      inc(r.porEstado, tx.status ?? '(sin status)');

      const pago = tx.paymentData ?? null;
      inc(r.porMetodo, pago?.paymentMethod ?? '(sin paymentMethod)');
      if (pago?.payer) r.conPagador += 1;
      if (pago?.receiver) r.conReceptor += 1;
      if (pago?.payer?.documentNumber || pago?.receiver?.documentNumber) r.conDocumentoContraparte += 1;
      if (tieneClavePix(pago)) r.conClavePix += 1;

      const meta = tx.creditCardMetadata ?? null;
      if (meta) {
        r.conMetadatosTarjeta += 1;
        if (meta.billId) {
          r.conFactura += 1;
          if (tx.status === 'PENDING') r.pendientesConFactura += 1;
        }
        if ((meta.totalInstallments ?? 1) > 1) r.enCuotas += 1;
        if ((meta.installmentNumber ?? 1) > 1) r.cuotasConNumeroMayorQueUno += 1;
      }

      const mes = String(tx.date ?? '').slice(0, 7);
      if (/^\d{4}-\d{2}$/.test(mes)) {
        if (!r.mesMasAntiguo || mes < r.mesMasAntiguo) r.mesMasAntiguo = mes;
        if (!r.mesMasReciente || mes > r.mesMasReciente) r.mesMasReciente = mes;
      }
    }
  }
  return r;
}

// =========================================================================
// Comparación entre ejecuciones (puro)
// =========================================================================

/** Lo que se recuerda de cada transacción: id opaco → estado y huella. */
export function instantaneaIds(porCuenta) {
  const ids = {};
  for (const { cuenta, transacciones } of porCuenta) {
    for (const tx of transacciones) {
      ids[idOpaco(tx.id)] = {
        estado: tx.status ?? null,
        factura: Boolean(tx.creditCardMetadata?.billId),
        huella: huella(tx, cuenta.id),
      };
    }
  }
  return ids;
}

/**
 * Compara dos instantáneas.
 *
 * - `pendienteAConfirmado`: mismo id, pasó de PENDING a POSTED. Si es > 0, el id
 *   se conserva en esa transición: es lo que permite actualizar sin duplicar.
 * - `reemitidos`: un id desapareció y apareció otro con la misma huella. Es el
 *   caso raro que obliga a detectar duplicados por huella.
 */
export function comparar(anterior, actual) {
  const r = { nuevos: 0, desaparecidos: 0, pendienteAConfirmado: 0, otrosCambiosDeEstado: 0, ganaronFactura: 0, reemitidos: 0 };
  const huellasNuevas = new Map();

  for (const [id, v] of Object.entries(actual)) {
    const antes = anterior[id];
    if (!antes) {
      r.nuevos += 1;
      huellasNuevas.set(v.huella, (huellasNuevas.get(v.huella) ?? 0) + 1);
      continue;
    }
    if (antes.estado !== v.estado) {
      if (antes.estado === 'PENDING' && v.estado === 'POSTED') r.pendienteAConfirmado += 1;
      else r.otrosCambiosDeEstado += 1;
    }
    if (!antes.factura && v.factura) r.ganaronFactura += 1;
  }

  for (const [id, v] of Object.entries(anterior)) {
    if (actual[id]) continue;
    r.desaparecidos += 1;
    const n = huellasNuevas.get(v.huella) ?? 0;
    if (n > 0) {
      r.reemitidos += 1;
      huellasNuevas.set(v.huella, n - 1);
    }
  }
  return r;
}

/** Horas entre valores distintos de lastUpdatedAt: la cadencia real de refresco. */
export function cadencia(ejecuciones) {
  const vistos = [...new Set(ejecuciones.map((e) => e.itemLastUpdatedAt).filter(Boolean))].sort();
  const intervalos = [];
  for (let i = 1; i < vistos.length; i++) {
    intervalos.push(Math.round(((Date.parse(vistos[i]) - Date.parse(vistos[i - 1])) / 3_600_000) * 10) / 10);
  }
  return { refrescosObservados: vistos.length, intervalosHoras: intervalos };
}

// =========================================================================
// Modo público (puro)
// =========================================================================

/** Un conteo se convierte en presencia: true si hubo alguno. Recursivo en mapas. */
function aPresencia(v) {
  if (typeof v === 'number') return v > 0;
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, aPresencia(x)]));
  }
  return v;
}

/**
 * Versión del informe apta para un repositorio público.
 *
 * Incluso los conteos dicen algo de una vida financiera (cuántas compras al
 * mes, cuántas a plazos). Aquí cada conteo pasa a «hubo / no hubo» y el total
 * de transacciones desaparece. Se conservan la forma, las enumeraciones, los
 * códigos HTTP, las fechas del item y el rango de meses del histórico.
 */
export function paraPublicar(informe) {
  const { resumen, cambiosDesdeLaEjecucionAnterior, ...resto } = informe;
  const { transacciones, mesMasAntiguo, mesMasReciente, ...conteos } = resumen;
  // Las categorías de gasto (p. ej. «Eating out») describen hábitos: fuera.
  const sinCategorias = (forma) =>
    Object.fromEntries(Object.entries(forma ?? {}).map(([k, v]) => [k, /category$/i.test(k) ? { tipos: v.tipos } : v]));
  if (resto.forma) {
    resto.forma = Object.fromEntries(Object.entries(resto.forma).map(([k, v]) => [k, sinCategorias(v)]));
  }
  return {
    ...resto,
    modo: 'publico',
    cambiosDesdeLaEjecucionAnterior: cambiosDesdeLaEjecucionAnterior ? aPresencia(cambiosDesdeLaEjecucionAnterior) : null,
    resumen: { hayTransacciones: transacciones > 0, mesMasAntiguo, mesMasReciente, ...aPresencia(conteos) },
  };
}

// =========================================================================
// Red y E/S
// =========================================================================

function exigir(nombre) {
  // Copiar desde el móvil suele arrastrar un espacio o un salto de línea al
  // final, invisible en el formulario y suficiente para que Pluggy dé 401.
  const v = (process.env[nombre] ?? '').trim();
  if (!v) {
    console.error(`Falta la variable de entorno ${nombre}.`);
    process.exit(2);
  }
  return v;
}

async function main() {
  const clientId = exigir('PLUGGY_CLIENT_ID');
  const clientSecret = exigir('PLUGGY_CLIENT_SECRET');
  const itemId = exigir('PLUGGY_ITEM_ID');
  const salida = resolve(process.env.SONDA_SALIDA ?? join(RAIZ, 'docs', 'banco', 'forma-datos.json'));
  const carpetaLocal = join(AQUI, '.sonda-local');
  const historialRuta = join(carpetaLocal, 'historial.json');

  const llamadas = [];

  const auth = await fetch(`${API}/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId, clientSecret }),
  });
  llamadas.push({ ruta: 'POST /auth', http: auth.status });
  if (!auth.ok) {
    // Longitudes, nunca valores: ayudan a ver si un secreto está cortado o es otro campo.
    console.error(`La autenticación falló (HTTP ${auth.status}). Revisa CLIENT_ID y CLIENT_SECRET.`);
    console.error(`Longitudes recibidas: CLIENT_ID=${clientId.length}, CLIENT_SECRET=${clientSecret.length}, ITEM_ID=${itemId.length}.`);
    // Pluggy explica el 401 (p. ej. CLIENT_SECRET_EXPIRED). Solo se imprimen
    // sus campos de código y mensaje, nunca el cuerpo entero.
    try {
      const cuerpo = await auth.json();
      const motivo = [cuerpo?.code, cuerpo?.codeDescription, cuerpo?.message].filter(Boolean).join(' · ');
      if (motivo) console.error(`Motivo según Pluggy: ${motivo}`);
    } catch {
      /* sin cuerpo JSON */
    }
    console.error(`Prefijo del secreto correcto: ${clientSecret.startsWith('pluggy_sk_') ? 'sí' : 'no'}.`);
    process.exit(1);
  }
  const { apiKey } = await auth.json();
  if (!apiKey) {
    console.error('La respuesta de /auth no trae apiKey. Anota la forma y avisa.');
    process.exit(1);
  }

  /** GET que nunca aborta: devuelve null y deja el código anotado. */
  async function get(ruta, etiqueta) {
    try {
      const res = await fetch(`${API}${ruta}`, { headers: { 'X-API-KEY': apiKey } });
      llamadas.push({ ruta: etiqueta, http: res.status });
      return res.ok ? await res.json() : null;
    } catch (e) {
      llamadas.push({ ruta: etiqueta, http: null, error: e?.code ?? 'RED' });
      return null;
    }
  }

  const forma = { item: {}, cuentas: {}, transacciones: {}, facturas: {} };

  const item = await get(`/items/${encodeURIComponent(itemId)}`, 'GET /items/{id}');
  if (item) acumularForma(item, forma.item);

  const cuentas = await get(`/accounts?itemId=${encodeURIComponent(itemId)}`, 'GET /accounts?itemId');
  const listaCuentas = cuentas?.results ?? [];
  if (cuentas) acumularForma(cuentas, forma.cuentas);

  // GET /transactions (v1, paginado por páginas) responde 410 ENDPOINT_DEPRECATED
  // desde 2026: Pluggy exige GET /v2/transactions, con cursor y sin pageSize.
  // `next` puede llegar como URL completa o como cursor opaco; se aceptan los dos.
  const porCuenta = [];
  for (const cuenta of listaCuentas) {
    const transacciones = [];
    let ruta = `/v2/transactions?accountId=${encodeURIComponent(cuenta.id)}`;
    for (let pagina = 1; ruta && pagina <= 200; pagina++) {
      const r = await get(ruta, 'GET /v2/transactions?accountId');
      if (!r) break;
      acumularForma({ ...r, next: r.next == null ? null : '(cursor)' }, forma.transacciones);
      transacciones.push(...(r.results ?? []));
      if (!r.next) break;
      ruta = String(r.next).startsWith('http')
        ? String(r.next).replace(API, '')
        : `/v2/transactions?accountId=${encodeURIComponent(cuenta.id)}&cursor=${encodeURIComponent(r.next)}`;
    }
    porCuenta.push({ cuenta, transacciones });

    if (cuenta.type === 'CREDIT') {
      const facturas = await get(`/bills?accountId=${encodeURIComponent(cuenta.id)}`, 'GET /bills?accountId');
      if (facturas) acumularForma(facturas, forma.facturas);
    }
  }

  // --- historial local ----------------------------------------------------
  let historial = { ejecuciones: [], ids: null };
  try {
    historial = JSON.parse(await readFile(historialRuta, 'utf8'));
  } catch {
    /* primera ejecución */
  }
  const ahora = new Date().toISOString();
  const ids = instantaneaIds(porCuenta);
  const comparacion = historial.ids ? comparar(historial.ids, ids) : null;
  historial.ejecuciones.push({ ts: ahora, itemLastUpdatedAt: item?.lastUpdatedAt ?? null, itemStatus: item?.status ?? null });
  historial.ids = ids;
  await mkdir(carpetaLocal, { recursive: true });
  await writeFile(historialRuta, JSON.stringify(historial, null, 2));

  // --- informe anonimizado --------------------------------------------------
  const informe = {
    generadoEn: ahora,
    aviso: 'Solo forma y conteos. Sin importes, descripciones, nombres ni documentos. Revísalo antes de hacer commit.',
    llamadas,
    item: { estado: item?.status ?? null, executionStatus: item?.executionStatus ?? null, fechas: fechasDelItem(item) },
    ejecucionesRegistradas: historial.ejecuciones.length,
    cadenciaRefresco: cadencia(historial.ejecuciones),
    cambiosDesdeLaEjecucionAnterior: comparacion,
    resumen: resumir(porCuenta),
    forma: {
      item: ordenarForma(forma.item),
      cuentas: ordenarForma(forma.cuentas),
      transacciones: ordenarForma(forma.transacciones),
      facturas: ordenarForma(forma.facturas),
    },
  };

  const publico = process.env.SONDA_PUBLICO === '1';
  await mkdir(dirname(salida), { recursive: true });
  await writeFile(salida, `${JSON.stringify(publico ? paraPublicar(informe) : informe, null, 2)}\n`);

  if (publico) {
    // En un runner público los logs los ve cualquiera: ni conteos.
    console.log('Listo (modo público).');
    console.log(`Forma escrita en ${salida}`);
    return;
  }

  console.log(`Listo. ${informe.resumen.transacciones} transacciones en ${listaCuentas.length} cuentas.`);
  console.log(`Forma escrita en ${salida}`);
  if (comparacion) console.log('Cambios desde la ejecución anterior:', comparacion);
  console.log('Cadencia de refresco observada:', informe.cadenciaRefresco);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    // Sin volcar el objeto de error: podría arrastrar cabeceras con la apiKey.
    console.error('La sonda se detuvo:', e?.message ?? 'error desconocido');
    process.exit(1);
  });
}
