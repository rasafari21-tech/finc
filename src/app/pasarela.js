/**
 * Cliente de la pasarela en la PWA (Fase 7c).
 *
 * Empareja el iPhone, baja los movimientos por cursor, los descifra AQUÍ con la
 * clave privada del dispositivo (que nunca sale del teléfono) y se los pasa a
 * la bandeja. El cursor solo avanza cuando la página ya está guardada: si la
 * red se corta a mitad, la siguiente vez sigue donde quedó, sin duplicar.
 */

import { generarParDispositivo, descifrar } from '../datos/cifrado-banco.js';
import { normalizarConfiguracion, configuracionPorDefecto } from '../dominio/banco/propios.js';

/** Tu pasarela. No es secreta: sin el código de emparejar no da acceso a nada. */
export const PASARELA_POR_DEFECTO = 'https://finc-pasarela.rasafari21.workers.dev';

const LIMITE_PAGINA = 200;
const MAX_PAGINAS = 200;

/**
 * Deja la dirección de la pasarela en su origen: acepta que se pegue sin
 * «https://», con espacios, con «/» final o con una ruta detrás. Solo https,
 * salvo localhost para pruebas.
 */
export function normalizarUrl(texto) {
  let t = String(texto ?? '').replace(/\s+/g, '');
  if (!t) return null;
  if (!/^[a-z]+:\/\//i.test(t)) t = `https://${t}`;
  let u;
  try {
    u = new URL(t);
  } catch {
    return null;
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) return null;
  if (!u.hostname.includes('.') && !local) return null;
  return u.origin;
}

export class ErrorPasarela extends Error {
  constructor(codigo, http = null) {
    super(codigo);
    this.codigo = codigo;
    this.http = http;
  }
}

/**
 * @param {Object} deps
 * @param {Object} deps.repo
 * @param {ReturnType<import('./banco.js').crearBanco>} deps.banco
 * @param {Object} deps.reloj
 * @param {typeof fetch} [deps.fetch]
 */
export function crearPasarela({ repo, banco, reloj, fetch: f = (...a) => globalThis.fetch(...a) }) {
  async function datos() {
    return (await repo.estadoBanco()).pasarela ?? null;
  }

  async function pedir(ruta, { metodo = 'GET', cuerpo, token } = {}) {
    const p = await datos();
    const base = (p?.url ?? '').replace(/\/+$/, '');
    if (!base) throw new ErrorPasarela('SIN_PASARELA');
    const headers = {};
    if (cuerpo !== undefined) headers['Content-Type'] = 'application/json';
    const t = token ?? p?.token;
    if (t) headers.Authorization = `Bearer ${t}`;
    let res;
    try {
      res = await f(`${base}${ruta}`, { method: metodo, headers, body: cuerpo !== undefined ? JSON.stringify(cuerpo) : undefined });
    } catch {
      throw new ErrorPasarela('SIN_RED');
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new ErrorPasarela(json?.error ?? `HTTP_${res.status}`, res.status);
    return json;
  }

  const pasarela = {
    async emparejada() {
      const p = await datos();
      return Boolean(p?.url && p?.token && (await repo.dispositivoBanco())?.privada);
    },

    /**
     * Empareja este iPhone con tu pasarela.
     * @param {string} url     https://finc-pasarela.<tu-cuenta>.workers.dev
     * @param {string} codigo  el CODIGO_EMPAREJAR que pusiste en Cloudflare
     */
    async emparejar(url, codigo) {
      const limpia = normalizarUrl(url);
      if (!limpia) return { ok: false, codigo: 'URL_INVALIDA' };
      // La privada se crea NO exportable: ni FINC puede leerla en bruto.
      const par = await generarParDispositivo({ extraible: false });
      await repo.guardarEstadoBanco({ pasarela: { url: limpia, token: null } });
      let r;
      try {
        r = await pedir('/emparejar', { metodo: 'POST', cuerpo: { codigo: String(codigo ?? '').normalize('NFC').trim(), clavePublica: par.publicaJwk } });
      } catch (e) {
        await repo.guardarEstadoBanco({ pasarela: null });
        return { ok: false, codigo: e.codigo ?? 'ERROR' };
      }
      await repo.guardarDispositivoBanco({ privada: par.privada, publicaJwk: par.publicaJwk, emparejadoEn: reloj.ahora() });
      await repo.guardarEstadoBanco({ pasarela: { url: limpia, token: r.token, emparejadaEn: reloj.ahora() }, cursor: 0 });
      await banco.importarDesde();
      await pasarela.subirConfig().catch(() => null);
      await repo.agregarEvento({ tipo: 'BANCO_EMPAREJADO' });
      return { ok: true };
    },

    /** D12: sube reglas, cuentas propias, nómina y Caixinha. Sin importes. */
    async subirConfig() {
      const e = await repo.estadoBanco();
      const config = normalizarConfiguracion(e.config ?? configuracionPorDefecto());
      await pedir('/config', { metodo: 'POST', cuerpo: { config: { ...config, importarDesde: e.importarDesde ?? null, rescatesDesde: e.rescatesDesde ?? (e.rescatesDesdePeriodo ? null : '0000-01-01') } } });
      return { ok: true };
    },

    /** Estado de la conexión con Nubank según la pasarela. */
    async estado() {
      const r = await pedir('/estado');
      const { saldos, ...conexion } = r;
      await repo.guardarEstadoBanco({ conexion });
      if (saldos?.cuerpo) {
        try {
          const { privada } = await repo.dispositivoBanco();
          const s = JSON.parse(await descifrar(saldos.cuerpo, privada, 'saldos'));
          await repo.guardarEstadoBanco({ saldos: { ...s, ts: saldos.ts } });
        } catch {
          // un sobre que no es nuestro no rompe la sincronización
        }
      }
      return conexion;
    },

    /**
     * Sincroniza: estado → páginas cifradas → descifrar → bandeja → libro.
     * @param {{ forzar?: boolean }} op  forzar = pedir a la pasarela que relea Pluggy ya
     */
    async sincronizar({ forzar = false } = {}) {
      if (!(await pasarela.emparejada())) return { ok: false, codigo: 'NO_EMPAREJADO' };
      const { privada } = await repo.dispositivoBanco();
      // Deja al día la copia sin sellar que lee el Service Worker para los avisos.
      await repo.guardarEstadoBanco({ pasarela: await datos() });
      try {
        if (forzar) await pedir('/sincronizar', { metodo: 'POST' });
        await pasarela.estado();

        let cursor = (await repo.estadoBanco()).cursor ?? 0;
        let recibidos = 0;
        const ilegibles = [];
        for (let i = 0; i < MAX_PAGINAS; i++) {
          const pagina = await pedir(`/sync?desde=${cursor}&limite=${LIMITE_PAGINA}`);
          const entradas = [];
          for (const m of pagina.movimientos ?? []) {
            if (m.eliminado) {
              entradas.push({ seq: m.seq, idExterno: m.idExterno, eliminado: true, mov: null });
              continue;
            }
            // Un sobre que este iPhone no puede abrir (cifrado para otra clave,
            // alterado…) se salta y se anota: no puede bloquear todo lo demás.
            let mov = null;
            try {
              mov = JSON.parse(await descifrar(m.cuerpo, privada, m.idExterno));
            } catch {
              mov = null;
            }
            if (!mov || mov.idExterno !== m.idExterno) {
              ilegibles.push(m.idExterno);
              continue;
            }
            entradas.push({ seq: m.seq, idExterno: m.idExterno, eliminado: false, mov });
          }
          await banco.recibir(entradas);
          recibidos += entradas.length;
          cursor = pagina.cursor ?? cursor;
          await repo.guardarEstadoBanco({ cursor });
          if (!pagina.hayMas) break;
        }

        const procesados = await banco.procesar();
        await banco.ajustarAlBanco(); // D21: Esenciales = saldo real de la cuenta
        const aviso = ilegibles.length ? { codigo: 'SOBRES_ILEGIBLES', n: ilegibles.length, ts: reloj.ahora() } : null;
        await repo.guardarEstadoBanco({ ultimaSyncOk: reloj.ahora(), ultimoError: aviso });
        return { ok: true, recibidos, procesados, ilegibles: ilegibles.length, pendientes: (await banco.pendientes()).length };
      } catch (e) {
        const codigo = e?.codigo ?? 'ERROR';
        // Detalle técnico (tipo y mensaje del error, sin datos tuyos) para
        // poder diagnosticar un «ERROR» genérico desde una captura.
        const detalle = e?.codigo ? null : `${e?.name ?? 'Error'}: ${String(e?.message ?? e).slice(0, 120)}`;
        await repo.guardarEstadoBanco({ ultimoError: { codigo, detalle, ts: reloj.ahora() } });
        // Token rechazado: la pasarela se reemparejó o se revocó.
        if (e?.http === 401) await repo.guardarEstadoBanco({ pasarela: { ...(await datos()), token: null } });
        return { ok: false, codigo };
      }
    },

    // --- avisos push (D12) ---------------------------------------------

    /** Clave pública VAPID de tu pasarela, para suscribir este iPhone. */
    async claveAvisos() {
      return (await pedir('/push/clave')).clave;
    },

    async suscribirAvisos(suscripcion) {
      await pedir('/push/suscribir', { metodo: 'POST', cuerpo: { suscripcion } });
      await repo.guardarEstadoBanco({ avisos: { activos: true, desde: reloj.ahora() } });
      return { ok: true };
    },

    async probarAvisos() {
      return pedir('/push/probar', { metodo: 'POST' });
    },

    /** Revoca: la pasarela vacía su D1 y este iPhone olvida la clave. El libro no se toca. */
    async revocar() {
      try {
        await pedir('/revocar', { metodo: 'POST' });
      } catch (e) {
        if (e?.codigo !== 'NO_AUTORIZADO' && e?.codigo !== 'SIN_PASARELA') return { ok: false, codigo: e?.codigo ?? 'ERROR' };
      }
      await repo.borrarDispositivoBanco();
      await repo.guardarEstadoBanco({ pasarela: null, cursor: 0, conexion: null });
      await repo.agregarEvento({ tipo: 'BANCO_REVOCADO' });
      return { ok: true };
    },
  };

  return pasarela;
}
