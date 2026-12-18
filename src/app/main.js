/**
 * Arranque y cableado de la interfaz.
 *
 * Un unico oyente en la raiz resuelve todos los eventos por delegacion, y un
 * unico render repinta. A esta escala es mas rapido y mucho menos codigo que
 * cualquier framework.
 *
 * Sin pantalla de bloqueo: la app abre directa (§17). Lo unico que puede
 * interponerse es el alta, y solo la primera vez.
 */

import { crearMotor } from '../datos/motor-idb.js';
import { crearBoveda, haySubtle } from '../datos/boveda.js';
import { crearRepo } from '../datos/repo.js';
import { crearComandos } from './comandos.js';
import { crearBanco } from './banco.js';
import { crearPasarela, PASARELA_POR_DEFECTO } from './pasarela.js';
import { ISPB_CAIXA } from '../dominio/banco/propios.js';
import { relojReal } from './reloj.js';
import { crearEstado, capturaVacia } from './estado.js';

import { parsearCentavos, formatear } from '../dominio/dinero.js';
import { ORDEN, ETIQUETAS, FONDO_AHORRO, CARTERA_INVERSION } from '../dominio/buckets.js';
import { POR_ID as CATEGORIAS } from '../dominio/categorias.js';
import { destinosDe, destinoAutomatico } from '../dominio/destinos.js';
import { previoDeSeleccion, limpiarSeleccion } from '../dominio/informales.js';

import {
  cabecera, panelTechos, saldoReal, teclado, fichasBucket, fichasIngreso,
  visor, avisoDiagnostico, avisoSobrante, avisosBanco, TEXTO_ERROR, esc,
} from '../ui/componentes.js';
import {
  hojaRechazo, hojaDetalleTecho, hojaInforme, hojaDiagnostico, hojaCategorias,
  hojaAjustes, hojaFondos, hojaAlta, hojaDestinos, hojaSobrante,
  hojaMovimiento, hojaImportar, hojaDetalles, hojaHistorial, hojaIntro, hojaPendiente, recordarPor,
} from '../ui/hojas.js';

const raiz = document.getElementById('app');
const capaHojas = document.getElementById('hojas');
const capaBrindis = document.getElementById('brindis');

const estado = crearEstado({
  cargando: true,
  captura: capturaVacia(),
  hoja: null,
  brindis: null,
  banda: null,
});

let repo;
let comandos;
let banco;
let pasarela;
let boveda;
let reloj;
let temporizadorBrindis = null;

// =========================================================================
// Arranque
// =========================================================================

async function arrancar() {
  reloj = relojReal();
  const motor = await crearMotor();
  boveda = crearBoveda();
  repo = crearRepo(motor, boveda);

  // Sin PIN: el acceso es directo. Los datos quedan en claro en el
  // dispositivo, y eso se dice una vez en Ajustes, no en una banda que
  // molesta cada vez que abres la app.
  boveda.abrirEnClaro(haySubtle() ? 'SIN_PIN' : 'SIN_CRYPTO');

  comandos = crearComandos(repo, reloj);
  banco = crearBanco(repo, comandos, reloj);
  pasarela = crearPasarela({ repo, banco, reloj });
  const arranque = await comandos.arrancar();
  const instantanea = await comandos.instantanea();

  estado.set({ cargando: false, ...instantanea });
  await cargarBanco();

  if (arranque.necesitaAlta) {
    abrirHoja({ tipo: 'alta' });
  } else if (arranque.cierres.length) {
    // Si acaba de cerrarse un mes, se enseña el informe sin que lo pidan.
    abrirHoja({ tipo: 'informe', informe: arranque.cierres[arranque.cierres.length - 1].informe });
  }

  document.addEventListener('visibilitychange', () => {
    // Al volver a primer plano puede haber cruzado la medianoche del dia 1.
    if (!document.hidden) refrescar().then(() => sincronizarBanco());
  });

  // Sin bloquear la apertura: los movimientos del banco llegan detrás. Si se
  // abrió desde un aviso de «por clasificar», se pregunta en cuanto lleguen.
  const desdeAviso = new URLSearchParams(location.search).get('abrir') === 'pendientes';
  // Sincronización automática con la app abierta (las tres vías además de
  // abrirla y volver a ella): cada 10 minutos si está en primer plano, al
  // volver la conexión y cuando llega un aviso de Nubank.
  setInterval(() => {
    if (!document.hidden) sincronizarBanco();
  }, ESPERA_SYNC_AUTO_MS + 5_000);
  window.addEventListener('online', () => sincronizarBanco({ forzar: true }));
  navigator.serviceWorker?.addEventListener('message', (evento) => {
    if (evento.data?.type === 'BANCO_AVISO') sincronizarBanco({ forzar: true });
  });

  sincronizarBanco({ forzar: desdeAviso }).then(async () => {
    if (desdeAviso && !estado.get().hoja) await abrirPendiente();
  });
}

// =========================================================================
// Importación bancaria
// =========================================================================

const ESPERA_SYNC_AUTO_MS = 10 * 60_000;
let syncEnCurso = null;
let ultimaSyncAuto = 0;

async function cargarBanco() {
  if (!banco) return;
  estado.set({ banco: await banco.resumen(), configBanco: await banco.config.leer() });
}

/**
 * Sincroniza con la pasarela. Automática al abrir y al volver a primer plano
 * (como mucho cada 10 minutos); forzada desde Ajustes.
 *
 * Si aparecen movimientos que necesitan tu decisión, FINC te pregunta por el
 * primero sin esperar a que lo busques.
 */
async function sincronizarBanco({ forzar = false } = {}) {
  if (!pasarela || !(await pasarela.emparejada())) return null;
  if (!forzar && Date.now() - ultimaSyncAuto < ESPERA_SYNC_AUTO_MS) return null;
  if (syncEnCurso) return syncEnCurso;
  ultimaSyncAuto = Date.now();
  const antes = estado.get().banco?.pendientes ?? 0;
  syncEnCurso = (async () => {
    try {
      const conf = await banco.asegurarConfiguracion({ emparejado: true });
      if (conf.cambiado) pasarela.subirConfig().catch(() => null);
      const r = await pasarela.sincronizar({ forzar });
      // El mes abierto se rige por el banco: la primera vez se reconstruye solo.
      if (r.ok) {
        const re = await banco.asegurarMesDesdeBanco();
        if (re?.ok) brindar(`Mes rehecho con Nubank desde el ${re.inicio.slice(8, 10)}/${re.inicio.slice(5, 7)}.${re.pendientes ? ` ${re.pendientes} para clasificar.` : ''}`);
      }
      await refrescar();
      const ahora = estado.get().banco?.pendientes ?? 0;
      if (r.ok && ahora > antes && !estado.get().hoja) await abrirPendiente();
      return r;
    } finally {
      syncEnCurso = null;
    }
  })();
  return syncEnCurso;
}

async function abrirPendiente(extra = {}) {
  const [primero] = await banco.pendientes();
  if (!primero) {
    cerrarHoja();
    return;
  }
  abrirHoja({ tipo: 'pendiente', reg: primero, recordar: false, ...extra });
}

/** Aplica tu decisión al pendiente abierto y pasa al siguiente. */
async function decidirPendiente(decision) {
  const h = estado.get().hoja;
  if (h?.tipo !== 'pendiente') return;
  const rec = h.recordar ? recordarPor(h.reg.mov).por : null;
  const r = await banco.resolver(h.reg.idExterno, { ...decision, recordar: rec ?? undefined });
  if (!r.ok) {
    if (r.veredicto) {
      estado.set({ hoja: { ...h, paso: null, veredicto: r.veredicto, decisionPrevia: decision } });
      return;
    }
    brindar(r.faltaDestino ? 'Falta elegir a dónde va.' : 'No se pudo guardar.');
    return;
  }
  await refrescar();
  if (r.regla) brindar(r.aplicadaA ? `Recordado. Se aplicó también a ${r.aplicadaA} más.` : 'Recordado para la próxima.');
  const [siguiente] = await banco.pendientes();
  if (siguiente) abrirHoja({ tipo: 'pendiente', reg: siguiente, recordar: false });
  else {
    cerrarHoja();
    brindar('Todo clasificado.');
  }
  if (r.regla) pasarela.subirConfig().catch(() => null);
}

/** Tras cambiar la configuración bancaria: repintar Ajustes y avisar a la pasarela (D12). */
async function despuesDeConfig(texto) {
  await cargarBanco();
  abrirHoja({ tipo: 'ajustes', estadisticas: await repo.estadisticas() });
  if (texto) brindar(texto);
  if (await pasarela.emparejada()) pasarela.subirConfig().catch(() => null);
}

async function refrescar() {
  const cierres = await comandos.asegurarPeriodos();
  const instantanea = await comandos.instantanea();
  estado.set(instantanea);
  await cargarBanco();

  // La compactacion va DESPUES del cierre y sin bloquear el render: el cierre
  // tiene que terminar en milisegundos, comprimir dos años de historia no.
  if (cierres.length) {
    setTimeout(() => {
      comandos.compactarMesesFrios().catch((e) => console.warn('compactación:', e?.message));
    }, 2_000);
  }
}

// =========================================================================
// Render
// =========================================================================

/** Aplica separador de miles a lo que se va tecleando. */
function formatearEntrada(digitos) {
  if (!digitos) return '0';
  const [enteros, decimales] = digitos.split(',');
  const conMiles = enteros.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return decimales !== undefined ? `${conMiles},${decimales}` : conMiles;
}

function pistaDeCaptura(s) {
  const c = s.captura;
  if (!c.digitos) return c.modo === 'ingreso' ? 'Teclea lo que entró' : 'Teclea el importe';

  if (c.modo === 'ingreso') {
    const n = limpiarSeleccion(c.bucketsIngreso).length;
    if (n === 1) return 'Va entero al techo marcado';
    return `Se divide entre los ${n} techos marcados`;
  }

  if (!c.bucket) return 'Elige un techo';
  if (c.destinoTexto) return `${ETIQUETAS[c.bucket]} · ${c.destinoTexto}`;
  if (c.destinoId) {
    const d = destinosDe(s.ajustes, c.bucket).find((x) => x.id === c.destinoId);
    if (d) return `${ETIQUETAS[c.bucket]} · ${d.nombre}`;
  }
  const cat = CATEGORIAS[c.categoryId];
  return cat ? `${ETIQUETAS[c.bucket]} · ${cat.nombre}` : ETIQUETAS[c.bucket];
}

/** Cuanto tocaria a cada techo marcado con lo que hay tecleado ahora mismo. */
function previoIngreso(s, centavos) {
  if (!s.periodo) return null;
  return previoDeSeleccion(centavos, s.periodo, limpiarSeleccion(s.captura.bucketsIngreso));
}

function render(s) {
  if (s.cargando) {
    raiz.innerHTML = '<div class="vacio" style="margin:auto">Abriendo…</div>';
    return;
  }
  if (!s.periodo) return;

  const centavos = parsearCentavos(s.captura.digitos);
  const hayImporte = Number.isInteger(centavos) && centavos > 0;
  const esIngreso = s.captura.modo === 'ingreso';
  const listo = hayImporte && (esIngreso || Boolean(s.captura.bucket));

  raiz.innerHTML = `
    ${s.banda ? `<div class="banda ${esc(s.banda.clase)}">${esc(s.banda.texto)}${
      s.banda.accion ? ` <button data-accion="${esc(s.banda.accion)}" style="font-weight:700;text-decoration:underline">${esc(s.banda.boton ?? 'OK')}</button>` : ''
    }</div>` : ''}
    ${cabecera(s.periodo, s)}

    <div class="zona-lectura">
      ${avisosBanco(s.banco)}
      ${avisoDiagnostico(s.diagnostico)}
      ${avisoSobrante(s)}
      ${panelTechos(s.periodo, s.fecha)}
      ${saldoReal(s.banco?.saldos)}
    </div>

    <div class="zona-captura">
      <div class="conmutador">
        <button data-accion="modo" data-modo="gasto" aria-pressed="${!esIngreso}">Gasto</button>
        <button data-accion="modo" data-modo="ingreso" aria-pressed="${esIngreso}">Ingreso</button>
      </div>

      ${visor(formatearEntrada(s.captura.digitos), pistaDeCaptura(s), s.captura.modo,
              s.ajustes?.moneda, !esIngreso, s.captura)}

      ${esIngreso
        ? fichasIngreso(limpiarSeleccion(s.captura.bucketsIngreso), previoIngreso(s, centavos))
        : fichasBucket(s.periodo, s.captura.bucket)}

      ${teclado()}

      <button class="confirmar" data-accion="confirmar" ${listo ? '' : 'disabled'}>
        ${esIngreso ? 'Registrar ingreso' : 'Guardar gasto'}
      </button>
    </div>`;

  // Si el foco está en un campo de la hoja, se guarda para devolverlo tras repintar.
  const activo = typeof document !== 'undefined' ? document.activeElement : null;
  const enfocado = activo && capaHojas.contains?.(activo) ? activo.dataset?.campo : null;
  capaHojas.innerHTML = s.hoja ? renderHoja(s) : '';
  restaurarBorradores();
  if (enfocado) capaHojas.querySelector?.(`[data-campo="${enfocado}"]`)?.focus?.({ preventScroll: true });
  sincronizarFoco(s.hoja?.tipo ?? null);
  capaBrindis.innerHTML = s.brindis
    ? `<div class="brindis"><span>${esc(s.brindis.texto)}</span>
         ${s.brindis.movimientoId
           ? `<button data-accion="deshacer" data-id="${esc(s.brindis.movimientoId)}">Deshacer</button>`
           : ''}</div>`
    : '';
}

function renderHoja(s) {
  const h = s.hoja;
  switch (h.tipo) {
    case 'alta':
      return hojaAlta({ moneda: s.ajustes?.moneda ?? 'R$' });
    case 'rechazo':
      return hojaRechazo({ ...h, captura: s.captura });
    case 'destinos':
      return hojaDestinos({
        bucket: h.bucket,
        ajustes: s.ajustes,
        captura: s.captura,
        importeTexto: s.captura.digitos ? `${s.ajustes?.moneda ?? 'R$'}${formatearEntrada(s.captura.digitos)}` : '',
      });
    case 'intro':
      return hojaIntro({
        paso: h.paso ?? 0,
        ingresoNormal: s.ajustes?.ingresoNormal?.montoCents ?? 0,
        pesos: s.ajustes?.pesos,
      });
    case 'historial':
      return hojaHistorial({ datos: h.datos, meses: h.meses, ajustes: s.ajustes });
    case 'movimiento':
      return hojaMovimiento({ ...h, ajustes: s.ajustes });
    case 'importar':
      return hojaImportar({ analisis: h.analisis, error: h.error });
    case 'detalles':
      return hojaDetalles({ captura: s.captura, periodo: s.periodo, fechaHoy: s.fecha });
    case 'sobrante':
      return hojaSobrante({
        pendiente: s.sobrantePendiente,
        sobranteActual: s.sobrante,
        historial: s.sobrantes,
        media: h.media ?? 0,
        fondos: s.fondos,
      });
    case 'detalle':
      return hojaDetalleTecho({ periodo: s.periodo, bucket: h.bucket, movimientos: s.ultimos, fecha: s.fecha });
    case 'informe':
      return hojaInforme({
        informe: h.informe ?? s.ultimoInforme,
        periodId: s.periodo.id,
        disponibles: h.disponibles ?? [],
      });
    case 'diagnostico':
      return hojaDiagnostico({ dx: s.diagnostico });
    case 'categorias':
      return hojaCategorias({ bucket: s.captura.bucket, modo: s.captura.modo });
    case 'ajustes':
      return hojaAjustes({ ajustes: s.ajustes, estadisticas: h.estadisticas, boveda, banco: s.banco, configBanco: s.configBanco, version: VERSION_APP, urlPorDefecto: PASARELA_POR_DEFECTO });
    case 'pendiente':
      return hojaPendiente({ ...h, ajustes: s.ajustes, quedan: s.banco?.pendientes ?? 1 });
    case 'fondos':
      return hojaFondos(h);
    default:
      return '';
  }
}

/**
 * Foco de las hojas.
 *
 * Al abrir una hoja el foco tiene que entrar en ella, y al cerrarla volver a
 * donde estaba. Sin esto, quien navegue con teclado o VoiceOver abre una hoja
 * y sigue con el foco detras, tabulando por una pantalla que ya no ve.
 *
 * El enfoque ocurre solo cuando CAMBIA la hoja, no en cada repintado: la hoja
 * se vuelve a dibujar con cada cambio de estado, y robar el foco cada vez
 * expulsaria al usuario del campo que esta escribiendo.
 */
let focoPrevio = null;
let tipoHojaVisible = null;

function abrirHoja(hoja) {
  if (!estado.get().hoja) focoPrevio = document.activeElement;
  estado.set({ hoja });
}

function cerrarHoja() {
  correccionPendiente = null;
  estado.set({ hoja: null });
  if (focoPrevio?.isConnected) focoPrevio.focus();
  focoPrevio = null;
}

const ENFOCABLES = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

function enfocables() {
  const hoja = capaHojas.querySelector('.hoja');
  return hoja ? [...hoja.querySelectorAll(ENFOCABLES)].filter((e) => !e.disabled) : [];
}

function sincronizarFoco(tipo) {
  if (tipo === tipoHojaVisible) return;
  tipoHojaVisible = tipo;
  if (!tipo) return;

  const hoja = capaHojas.querySelector('.hoja');
  if (!hoja) return;
  // Si la hoja pide escribir algo, el foco va al campo; si no, al contenedor,
  // que es lo que hace que el lector de pantalla lea el titulo.
  const campo = hoja.querySelector('input, textarea, select');
  (campo ?? hoja).focus({ preventScroll: true });
}

function brindar(texto, movimientoId = null) {
  if (temporizadorBrindis) clearTimeout(temporizadorBrindis);
  estado.set({ brindis: { texto, movimientoId } });
  temporizadorBrindis = setTimeout(() => estado.set({ brindis: null }), 8000);
}

// =========================================================================
// Acciones
// =========================================================================

const acciones = {
  // --- teclado ---------------------------------------------------------
  digito(el, s) {
    const d = s.captura.digitos;
    const [, dec] = d.split(',');
    if (dec !== undefined && dec.length >= 2) return;
    if (d.replace(/[^\d]/g, '').length >= 12) return;
    estado.set({ captura: { ...s.captura, digitos: d + el.dataset.valor } });
  },

  coma(_el, s) {
    if (s.captura.digitos.includes(',')) return;
    const base = s.captura.digitos === '' ? '0' : s.captura.digitos;
    estado.set({ captura: { ...s.captura, digitos: `${base},` } });
  },

  borrar(_el, s) {
    estado.set({ captura: { ...s.captura, digitos: s.captura.digitos.slice(0, -1) } });
  },

  modo(el, s) {
    estado.set({
      captura: {
        ...capturaVacia(),
        modo: el.dataset.modo,
        digitos: s.captura.digitos,
        bucketsIngreso: s.captura.bucketsIngreso,
      },
    });
  },

  /** Marca o desmarca un techo para el ingreso. Nunca se queda sin ninguno. */
  'alternar-ingreso'(el, s) {
    const b = el.dataset.bucket;
    const actual = limpiarSeleccion(s.captura.bucketsIngreso);
    const siguiente = actual.includes(b) ? actual.filter((x) => x !== b) : [...actual, b];
    if (!siguiente.length) return; // desmarcar el ultimo no hace nada
    estado.set({ captura: { ...s.captura, bucketsIngreso: siguiente } });
    destellarPulsado(el);
  },

  /**
   * Elegir techo. Reserva tiene un solo destino y se asigna sola; Inversion y
   * Recompensas abren la lista; Esenciales sigue con categorias y nota libre.
   */
  'elegir-bucket'(el, s) {
    const bucket = el.dataset.bucket;
    const automatico = destinoAutomatico(s.ajustes, bucket);
    const lista = destinosDe(s.ajustes, bucket);

    if (automatico) {
      estado.set({
        captura: { ...s.captura, bucket, destinoId: automatico.id, destinoTexto: null, categoryId: null },
      });
      return;
    }

    if (lista.length > 0) {
      estado.set({ captura: { ...s.captura, bucket, destinoId: null, destinoTexto: null, categoryId: null } });
      abrirHoja({ tipo: 'destinos', bucket });
      return;
    }

    // Esenciales: comportamiento de siempre
    if (s.captura.bucket === bucket) {
      abrirHoja({ tipo: 'categorias' });
      return;
    }
    estado.set({ captura: { ...s.captura, bucket, categoryId: categoriaPorDefecto(bucket) } });
  },

  'elegir-destino'(el, s) {
    const bucket = el.dataset.bucket;
    const destinoId = el.dataset.destino;
    const destino = destinosDe(s.ajustes, bucket).find((d) => d.id === destinoId);

    const captura = { ...s.captura, bucket, destinoId, destinoTexto: null };
    estado.set({ captura });

    // «Otro» se queda en la hoja para que escriban; el resto guarda ya.
    if (destino?.pideTexto) {
      abrirHoja({ tipo: 'destinos', bucket });
      setTimeout(() => capaHojas.querySelector('[data-campo="destinoTexto"]')?.focus(), 60);
      return;
    }
    cerrarHoja();
    if (parsearCentavos(captura.digitos) > 0) guardar(captura);
  },

  async 'confirmar-destino'(el, s) {
    const texto = capaHojas.querySelector('[data-campo="destinoTexto"]')?.value ?? '';
    if (!texto.trim()) {
      capaHojas.querySelector('.campo')?.classList.add('error');
      return;
    }
    const captura = { ...s.captura, bucket: el.dataset.bucket, destinoTexto: texto.trim() };
    estado.set({ captura, hoja: null });
    if (parsearCentavos(captura.digitos) > 0) await guardar(captura);
  },

  'elegir-categoria'(el, s) {
    estado.set({ captura: { ...s.captura, categoryId: el.dataset.cat }, hoja: null });
  },

  // --- confirmar -------------------------------------------------------
  async confirmar(_el, s) {
    await guardar(s.captura);
  },

  async 'aceptar-destino'(el, s) {
    await guardar({ ...s.captura, bucket: el.dataset.bucket, forzado: true });
  },

  async reintentar(_el, s) {
    await guardar(s.captura);
  },

  async 'confirmar-importe'(_el, s) {
    if (correccionPendiente) {
      const { id, importeCents } = correccionPendiente;
      correccionPendiente = null;
      const r = await comandos.editarMovimiento(id, { importeCents, confirmado: true });
      cerrarHoja();
      if (!r.ok) { brindar('No se pudo corregir.'); return; }
      await refrescar();
      brindar(`Corregido a ${formatear(importeCents)}.`);
      return;
    }
    await guardar({ ...s.captura, confirmado: true });
  },

  async 'confirmar-con-justificacion'(_el, s) {
    const texto = capaHojas.querySelector('[data-campo="justificacion"]')?.value ?? '';
    if (texto.trim().length < 15) {
      capaHojas.querySelector('.campo')?.classList.add('error');
      return;
    }
    await guardar({ ...s.captura, justificacion: texto });
  },

  'alternar-tag'(el, s) {
    const tag = el.dataset.tag;
    const tags = s.captura.tags.includes(tag)
      ? s.captura.tags.filter((t) => t !== tag)
      : [...s.captura.tags, tag];
    estado.set({ captura: { ...s.captura, tags, nota: leerNota() } });
  },

  'alternar-campo'(el, s) {
    const campo = el.dataset.campo;
    estado.set({ captura: { ...s.captura, [campo]: !s.captura[campo], nota: leerNota() } });
  },

  // --- detalles opcionales del registro (UX-04, UX-05) -----------------

  'ver-detalles'() {
    abrirHoja({ tipo: 'detalles' });
  },

  'guardar-detalles'(_el, s) {
    const nota = capaHojas.querySelector('[data-campo="nota"]')?.value ?? '';
    const fecha = capaHojas.querySelector('[data-campo="fecha"]')?.value || null;
    estado.set({ captura: { ...s.captura, nota: nota.trim(), localDate: fecha } });
    cerrarHoja();
  },

  'limpiar-detalles'(_el, s) {
    estado.set({ captura: { ...s.captura, nota: '', localDate: null } });
    cerrarHoja();
  },

  // --- corregir un movimiento (UX-01) -----------------------------------

  async 'ver-movimiento'(el) {
    const encontrado = await comandos.movimiento(el.dataset.id);
    if (!encontrado) return;
    abrirHoja({ tipo: 'movimiento', ...encontrado });
  },

  async 'guardar-correccion'(el, s) {
    const texto = capaHojas.querySelector('[data-campo="nuevoImporte"]')?.value ?? '';
    const centavos = parsearCentavos(texto);
    if (!(centavos > 0)) {
      capaHojas.querySelector('.campo')?.classList.add('error');
      return;
    }
    const r = await comandos.editarMovimiento(el.dataset.id, { importeCents: centavos });
    if (!r.ok) {
      if (r.veredicto) {
        // Si la correccion trae otro importe raro, se pregunta igual que en un
        // registro nuevo, y al confirmar se retoma por donde iba.
        correccionPendiente = { id: el.dataset.id, importeCents: centavos };
        abrirHoja({ tipo: 'rechazo', veredicto: r.veredicto, requiere: r.requiere });
      } else {
        brindar('No se pudo corregir.');
      }
      return;
    }
    correccionPendiente = null;
    cerrarHoja();
    await refrescar();
    brindar(`Corregido a ${formatear(centavos)}.`);
  },

  async 'anular-movimiento'(el) {
    const r = await comandos.anularMovimiento(el.dataset.id);
    cerrarHoja();
    if (!r.ok) { brindar('No se pudo anular.'); return; }
    await refrescar();
    brindar('Movimiento anulado.');
  },

  async 'corregir-en-abierto'(el, s) {
    const encontrado = await comandos.movimiento(el.dataset.id);
    cerrarHoja();
    if (!encontrado) return;
    const m = encontrado.movimiento;
    estado.set({
      captura: {
        ...capturaVacia(),
        modo: m.tipo === 'ingreso' ? 'ingreso' : 'gasto',
        bucket: m.bucket,
        categoryId: m.categoryId,
        destinoId: m.destinoId,
        destinoTexto: m.destinoTexto,
        nota: `Corrección de ${m.localDate}`,
      },
    });
    brindar('Teclea el importe de la corrección.');
  },

  // --- restaurar una copia (UX-03) --------------------------------------

  'ver-importar'() {
    abrirHoja({ tipo: 'importar' });
  },

  'elegir-copia'() {
    const entrada = document.createElement('input');
    entrada.type = 'file';
    entrada.accept = 'application/json,.json';
    entrada.addEventListener('change', async () => {
      const archivo = entrada.files?.[0];
      if (!archivo) return;
      try {
        const datos = JSON.parse(await archivo.text());
        const analisis = await comandos.analizarCopia(datos);
        if (!analisis.valido) {
          abrirHoja({ tipo: 'importar', error: analisis.motivo });
          return;
        }
        copiaPendiente = datos;
        abrirHoja({ tipo: 'importar', analisis });
      } catch (e) {
        abrirHoja({ tipo: 'importar', error: 'No es un archivo JSON válido.' });
      }
    });
    entrada.click();
  },

  async 'confirmar-restauracion'() {
    if (!copiaPendiente) return;
    const r = await comandos.restaurarCopia(copiaPendiente);
    copiaPendiente = null;
    cerrarHoja();
    if (!r.ok) { brindar(r.motivo ?? 'No se pudo restaurar.'); return; }
    await refrescar();
    brindar(`Restaurados ${r.resumen.movimientos} movimientos de ${r.resumen.periodos} meses.`);
  },

  async deshacer(el) {
    const r = await comandos.deshacer(el.dataset.id);
    estado.set({ brindis: null });
    if (r.ok) await refrescar();
  },

  // --- distribucion de ingresos ----------------------------------------

  // --- alta -------------------------------------------------------------

  async 'guardar-alta'() {
    const texto = capaHojas.querySelector('[data-campo="altaIngreso"]')?.value ?? '';
    const centavos = parsearCentavos(texto);
    if (!(centavos > 0)) {
      capaHojas.querySelector('.campo')?.classList.add('error');
      return;
    }
    await comandos.configurarIngresoNormal(centavos);
    await refrescar();
    abrirHoja({ tipo: 'intro', paso: 0 });
  },

  async 'saltar-alta'() {
    const ajustes = await repo.ajustes();
    await repo.guardarAjustes({
      ...ajustes,
      ingresoNormal: { ...ajustes.ingresoNormal, configurado: true, montoCents: 0 },
    });
    await refrescar();
    abrirHoja({ tipo: 'intro', paso: 0 });
  },

  // --- introduccion (UX-10) ---------------------------------------------

  'ver-intro'() {
    abrirHoja({ tipo: 'intro', paso: 0 });
  },

  async 'intro-siguiente'(el) {
    const paso = Number(el.dataset.paso);
    if (paso >= 3) { cerrarHoja(); await refrescar(); return; }
    abrirHoja({ tipo: 'intro', paso });
  },

  'intro-saltar'() {
    cerrarHoja();
  },

  // --- hojas -----------------------------------------------------------
  'cerrar-hoja': cerrarHoja,

  'detalle-techo'(el) {
    abrirHoja({ tipo: 'detalle', bucket: el.dataset.bucket });
  },

  async 'ver-fondos'() {
    abrirHoja({
      tipo: 'fondos',
      fondos: await repo.fondos(),
      entradasAhorro: await repo.entradasFondo(FONDO_AHORRO, 12),
      entradasCartera: await repo.entradasFondo(CARTERA_INVERSION, 12),
    });
  },

  // --- historial (UX-02) e informes por mes (UX-12) ---------------------

  async 'ver-historial'(_el, s) {
    await mostrarHistorial({ periodId: s.periodo.id });
  },

  async 'filtrar-techo'(el, s) {
    const f = s.hoja?.datos?.filtro ?? {};
    await mostrarHistorial({
      periodId: s.hoja.datos.periodId,
      bucket: el.dataset.bucket || null,
      texto: capaHojas.querySelector('[data-campo="buscaHistorial"]')?.value ?? f.texto ?? '',
    });
  },

  async 'ver-informe'(_el, s) {
    const disponibles = (await repo.informes()).map((i) => i.periodId);
    abrirHoja({ tipo: 'informe', informe: s.ultimoInforme, disponibles });
  },

  async 'ver-sobrante'() {
    const { media } = await comandos.historialSobrantes();
    abrirHoja({ tipo: 'sobrante', media });
  },

  'ver-diagnostico'() {
    abrirHoja({ tipo: 'diagnostico' });
  },

  async 'ver-ajustes'() {
    abrirHoja({ tipo: 'ajustes', estadisticas: await repo.estadisticas() });
  },

  'ver-esenciales'() {
    abrirHoja({ tipo: 'detalle', bucket: 'ESENCIALES' });
  },

  // --- sobrante ---------------------------------------------------------

  async 'resolver-sobrante'(el) {
    const r = await comandos.resolverSobrante(el.dataset.periodo, el.dataset.destino);
    cerrarHoja();
    await refrescar();
    if (r.ok) {
      brindar(
        el.dataset.destino === 'NADA'
          ? 'Anotado. El sobrante queda registrado igual.'
          : `${formatear(r.registro.sobranteCents)} colocados. El historial no cambia.`,
      );
    }
  },

  // --- diagnostico -----------------------------------------------------
  async 'aplicar-propuesta'(_el, s) {
    await comandos.aplicarPropuesta(s.diagnostico.propuesta.pesosBps);
    cerrarHoja();
    await refrescar();
    brindar('Nuevo reparto aplicado desde el próximo ciclo.');
  },

  async 'posponer-diagnostico'(_el, s) {
    const ajustes = await repo.ajustes();
    await repo.guardarAjustes({ ...ajustes, diagnosticoPospuestoHasta: s.periodo.id });
    cerrarHoja();
  },

  // --- ajustes ---------------------------------------------------------

  async 'guardar-ingreso-normal'() {
    const centavos = parsearCentavos(capaHojas.querySelector('[data-campo="ingresoNormal"]')?.value ?? '');
    if (!(centavos > 0)) {
      capaHojas.querySelector('.campo')?.classList.add('error');
      return;
    }
    await comandos.configurarIngresoNormal(centavos, { aplicarYa: false });
    await refrescar();
    abrirHoja({ tipo: 'ajustes', estadisticas: await repo.estadisticas() });
    brindar(`Ingreso mensual: ${formatear(centavos)}.`);
  },

  async 'añadir-destino'(el) {
    const nombre = prompt('Nombre del destino');
    if (!nombre?.trim()) return;
    const bucket = el.dataset.bucket;
    const ajustes = await repo.ajustes();
    const lista = [...destinosDe(ajustes, bucket)];
    lista.splice(Math.max(0, lista.length - 1), 0, {
      id: `u-${Date.now().toString(36)}`,
      nombre: nombre.trim(),
      pideTexto: false,
    });
    await repo.guardarAjustes({ ...ajustes, destinos: { ...ajustes.destinos, [bucket]: lista } });
    await refrescar();
    abrirHoja({ tipo: 'ajustes', estadisticas: await repo.estadisticas() });
  },

  async 'renombrar-destino'(el) {
    const { bucket, destino } = el.dataset;
    const ajustes = await repo.ajustes();
    const lista = destinosDe(ajustes, bucket);
    const actual = lista.find((d) => d.id === destino);
    const nombre = prompt('Nuevo nombre (vacío para borrarlo)', actual?.nombre ?? '');
    if (nombre === null) return;

    const nueva = nombre.trim()
      ? lista.map((d) => (d.id === destino ? { ...d, nombre: nombre.trim() } : d))
      : lista.filter((d) => d.id !== destino);

    await repo.guardarAjustes({ ...ajustes, destinos: { ...ajustes.destinos, [bucket]: nueva } });
    await refrescar();
    abrirHoja({ tipo: 'ajustes', estadisticas: await repo.estadisticas() });
  },

  async 'alternar-aviso'(el) {
    const clave = el.dataset.aviso;
    const ajustes = await repo.ajustes();
    const n = { ...ajustes.notificaciones, [clave]: !ajustes.notificaciones[clave] };
    await repo.guardarAjustes({ ...ajustes, notificaciones: n });
    await refrescar();
    abrirHoja({ tipo: 'ajustes', estadisticas: await repo.estadisticas() });
  },

  // --- importación bancaria ------------------------------------------
  /** Activa la versión nueva que espera y recarga. Solo tras un toque: nunca a mitad de teclear. */
  'actualizar-app'() {
    const espera = registroSW?.waiting;
    if (!espera) {
      location.reload();
      return;
    }
    navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true });
    espera.postMessage({ type: 'ACTIVAR_AHORA' });
  },

  /** «El banco manda»: rehace el mes abierto con lo que trae Nubank. */
  async 'banco-reconstruir'() {
    if (!confirm('Se quitan de este mes tus gastos e ingresos apuntados a mano y se rehace con lo que trae Nubank. Con el sueldo en partes, también el ingreso fijo del día 1. Se guarda una copia para deshacerlo. ¿Seguir?')) return;
    estado.set({ banda: { clase: 'ambar', texto: 'Reconstruyendo el mes con Nubank…' } });
    if (await pasarela.emparejada()) await pasarela.sincronizar();
    const r = await banco.reconstruirMes();
    estado.set({ banda: null });
    await refrescar();
    cerrarHoja();
    brindar(`Mes rehecho con Nubank. ${r.pendientes ? `${r.pendientes} para clasificar.` : 'Nada pendiente.'}`);
    if (r.pendientes) await abrirPendiente();
  },

  async 'banco-deshacer-reconstruccion'() {
    if (!confirm('Vuelve todo exactamente a como estaba antes de reconstruir el mes. ¿Seguir?')) return;
    const r = await banco.deshacerReconstruccion();
    if (!r.ok) {
      brindar('No hay copia que restaurar.');
      return;
    }
    location.reload();
  },

  /** Sueldo en partes (D14). */
  async 'alternar-ciclo'(_el, s) {
    const activo = !s.ajustes?.ciclo?.activo;
    await comandos.configurarCiclo({ activo });
    await banco.config.fijarAdelanto(activo ? [ISPB_CAIXA] : []);
    await refrescar();
    abrirHoja({ tipo: 'ajustes', estadisticas: await repo.estadisticas() });
    brindar(activo ? 'Sueldo en partes activado.' : 'Sueldo en partes desactivado: vuelve el ingreso fijo del día 1.');
    if (await pasarela.emparejada()) pasarela.subirConfig().catch(() => null);
  },

  async 'banco-pendiente'() {
    await abrirPendiente();
  },

  'banco-paso'(el, s) {
    estado.set({ hoja: { ...s.hoja, paso: el.dataset.paso, bucket: el.dataset.bucket ?? s.hoja.bucket, destino: null, veredicto: null } });
  },

  'banco-recordar'(_el, s) {
    estado.set({ hoja: { ...s.hoja, recordar: !s.hoja.recordar } });
  },

  async 'banco-decidir'(el) {
    await decidirPendiente({ accion: el.dataset.tipo, movementId: el.dataset.id || undefined });
  },

  async 'banco-categoria'(el) {
    await decidirPendiente({ accion: 'gasto', bucket: el.dataset.bucket, categoryId: el.dataset.cat });
  },

  async 'banco-destino'(el, s) {
    const bucket = el.dataset.bucket;
    const destino = destinosDe(s.ajustes, bucket).find((d) => d.id === el.dataset.destino);
    if (destino?.pideTexto) {
      estado.set({ hoja: { ...s.hoja, destino: destino.id } });
      setTimeout(() => capaHojas.querySelector('[data-campo="bancoTexto"]')?.focus(), 60);
      return;
    }
    await decidirPendiente({ accion: 'gasto', bucket, destinoId: el.dataset.destino });
  },

  async 'banco-destino-texto'(el) {
    const texto = capaHojas.querySelector('[data-campo="bancoTexto"]')?.value?.trim() ?? '';
    if (!texto) {
      capaHojas.querySelector('.campo')?.classList.add('error');
      return;
    }
    await decidirPendiente({ accion: 'gasto', bucket: el.dataset.bucket, destinoId: el.dataset.destino, destinoTexto: texto });
  },

  async 'banco-ingreso'(el) {
    await decidirPendiente({ accion: 'ingreso', categoryId: el.dataset.cat });
  },

  /** D17: qué harás con un rescate de Caixinha. */
  async 'banco-rescate'(el) {
    const d = el.dataset;
    await decidirPendiente(d.reponer ? { accion: 'rescate', reponer: true } : d.origen ? { accion: 'rescate', origen: d.origen } : { accion: 'rescate', uso: d.uso });
  },

  async 'banco-caixinha'(el) {
    await decidirPendiente({ accion: 'caixinha', bucket: el.dataset.bucket, destinoId: el.dataset.destino });
  },

  /** Aceptar lo que pide una regla núcleo (FORCE) o confirmar el importe (CONFIRMAR). */
  async 'banco-aceptar-regla'(_el, s) {
    const h = s.hoja;
    const v = h.veredicto ?? h.reg.veredicto;
    const c = h.reg.clasificacion ?? {};
    const previa = h.decisionPrevia ?? { accion: 'gasto', bucket: c.bucket, categoryId: c.categoryId, destinoId: c.destinoId };
    await decidirPendiente({ ...previa, aceptaForzado: v?.tipo === 'FORCE', confirmado: v?.tipo === 'CONFIRMAR' || previa.confirmado });
  },

  /**
   * Avisos con FINC cerrada. El permiso solo puede pedirse tras un toque, por
   * eso vive aquí y no en el arranque.
   */
  async 'banco-avisos'(_el, s) {
    if (s.banco?.avisos?.activos) {
      const r = await pasarela.probarAvisos().catch((e) => ({ error: e.codigo }));
      brindar(r.enviado ? 'Aviso de prueba enviado.' : `No se pudo enviar (${r.error ?? r.http ?? 'sin respuesta'}).`);
      return;
    }
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || typeof Notification === 'undefined') {
      brindar('Este navegador no admite avisos. En iPhone: añade FINC a la pantalla de inicio y ábrela desde ahí.');
      return;
    }
    const permiso = await Notification.requestPermission();
    if (permiso !== 'granted') {
      brindar('Sin permiso para avisos. Puedes darlo en Ajustes del iPhone > Notificaciones > finc.');
      return;
    }
    const clave = await pasarela.claveAvisos();
    const bytes = Uint8Array.from(atob(clave.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    const reg = await navigator.serviceWorker.ready;
    const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes }));
    await pasarela.suscribirAvisos(sub.toJSON());
    await cargarBanco();
    abrirHoja({ tipo: 'ajustes', estadisticas: await repo.estadisticas() });
    brindar('Avisos activados.');
  },

  async 'banco-sincronizar'() {
    estado.set({ banda: { clase: 'ambar', texto: 'Sincronizando con Nubank…' } });
    const r = await sincronizarBanco({ forzar: true });
    estado.set({ banda: null });
    if (!r) return;
    if (!r.ok) brindar(TEXTO_ERROR[r.codigo] ?? `No se pudo sincronizar (${r.codigo}).`);
    else brindar(r.recibidos ? `${r.recibidos} movimiento${r.recibidos === 1 ? '' : 's'} de Nubank.` : 'Nubank: nada nuevo.');
    if (estado.get().hoja?.tipo === 'ajustes') abrirHoja({ tipo: 'ajustes', estadisticas: await repo.estadisticas() });
  },

  async 'banco-emparejar'() {
    const url = capaHojas.querySelector('[data-campo="pasarelaUrl"]')?.value || borradores.pasarelaUrl || '';
    const codigo = capaHojas.querySelector('[data-campo="pasarelaCodigo"]')?.value || borradores.pasarelaCodigo || '';
    if (!url.trim() || !codigo.trim()) {
      brindar(!url.trim() ? 'Falta la dirección de la pasarela.' : 'Falta el código de emparejar.');
      return;
    }
    const r = await pasarela.emparejar(url, codigo);
    if (!r.ok) {
      const textos = { URL_INVALIDA: 'Esa dirección no parece la de tu pasarela (…workers.dev).', CODIGO_INVALIDO: 'El código no coincide con el de la pasarela.', CODIGO_YA_USADO: 'Ese código ya se usó. Para emparejar de nuevo hace falta uno nuevo.', PASARELA_SIN_CODIGO: 'La pasarela no tiene código de emparejar cargado. Vuelve a desplegarla.', SIN_RED: 'Sin conexión con la pasarela.' };
      brindar(textos[r.codigo] ?? `No se pudo emparejar (${r.codigo}).`);
      return;
    }
    olvidarBorradores('pasarelaUrl', 'pasarelaCodigo');
    brindar('iPhone emparejado. Trayendo movimientos…');
    await cargarBanco();
    abrirHoja({ tipo: 'ajustes', estadisticas: await repo.estadisticas() });
    await sincronizarBanco({ forzar: true });
  },

  async 'banco-revocar'() {
    if (!confirm('Se desconecta Nubank: la pasarela borra lo que guardaba y este iPhone olvida su clave. Lo que ya está en FINC se queda. ¿Seguro?')) return;
    const r = await pasarela.revocar();
    brindar(r.ok ? 'Conexión revocada. Recuerda revocar también el acceso en meu.pluggy.ai.' : `No se pudo revocar (${r.codigo}).`);
    await cargarBanco();
    abrirHoja({ tipo: 'ajustes', estadisticas: await repo.estadisticas() });
  },

  async 'banco-agregar-cuenta'() {
    const valor = (c) => capaHojas.querySelector(`[data-campo="${c}"]`)?.value?.trim() ?? '';
    const elegido = valor('cpBanco');
    const ispb = elegido === 'otro' ? valor('cpIspb') : elegido;
    const titular = valor('cpTitular');
    const cuenta = valor('cpCuenta');
    if (!ispb || (!titular && !cuenta)) {
      brindar('Pon el banco y, además, el titular o el número de cuenta.');
      return;
    }
    await banco.config.agregarCuenta({ banco: ispb, titular, cuenta, alias: titular || null });
    olvidarBorradores('cpIspb', 'cpTitular', 'cpCuenta');
    await despuesDeConfig('Cuenta propia añadida.');
  },

  async 'banco-quitar-cuenta'(el) {
    await banco.config.quitarCuenta(Number(el.dataset.indice));
    await despuesDeConfig('Cuenta quitada.');
  },

  async 'banco-caixinha-alternar'(el) {
    await banco.config.alternarCaixinha(el.dataset.bucket, el.dataset.destino);
    await despuesDeConfig();
  },

  async 'banco-quitar-regla'(el) {
    await banco.config.quitarRegla(el.dataset.id);
    await despuesDeConfig('Regla quitada.');
  },

  async exportar() {
    const datos = await repo.exportar();
    const blob = new Blob([JSON.stringify(datos, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `finc-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  },

  async 'borrar-todo'() {
    if (!confirm('Se borra todo el historial de este dispositivo. No hay vuelta atrás. ¿Seguro?')) return;
    await repo.vaciar();
    location.reload();
  },
};

function categoriaPorDefecto(bucket) {
  const s = estado.get();
  const previos = (s.ultimos ?? []).filter((m) => m.bucket === bucket && m.categoryId);
  if (previos.length) return previos[0].categoryId;
  const cats = Object.values(CATEGORIAS).filter((c) => c.defaultBucket === bucket);
  return cats[0]?.id ?? null;
}

function leerNota() {
  return capaHojas.querySelector('[data-campo="nota"]')?.value ?? estado.get().captura.nota;
}

/** Abre o refresca el historial conservando el filtro. */
async function mostrarHistorial(filtro) {
  const datos = await comandos.historial(filtro);
  const meses = await comandos.mesesDisponibles();
  abrirHoja({ tipo: 'historial', datos, meses });
}

/** Copia a la espera de confirmacion en la hoja de restaurar. */
let copiaPendiente = null;

/** Correccion frenada por una regla, a la espera de que se confirme. */
let correccionPendiente = null;

/**
 * Acuse de recibo visual.
 *
 * Aqui habia nueve llamadas a navigator.vibrate(). Safari en iOS no implementa
 * esa API: no vibraba nada y nunca lo hizo. La confirmacion al tocar si aporta;
 * lo que fallaba era el canal. Un destello corto sobre el propio elemento
 * llega siempre y respeta prefers-reduced-motion desde el CSS.
 */
function destellar(el) {
  if (!el) return;
  el.classList.remove('destello');
  void el.offsetWidth; // fuerza reinicio de la animacion si se repite rapido
  el.classList.add('destello');
  setTimeout(() => el.classList.remove('destello'), 320);
}

/** Destella el boton que se acaba de pulsar, sea cual sea. */
function destellarPulsado(el) {
  destellar(el);
}

/** Camino unico de guardado de gastos. */
async function guardar(captura) {
  if (captura.modo === 'ingreso') {
    return guardarIngreso(parsearCentavos(captura.digitos), captura.bucketsIngreso);
  }

  const centavos = parsearCentavos(captura.digitos);
  if (!(centavos > 0)) return;

  const nota = leerNota();
  const razon = capaHojas.querySelector('[data-campo="razonReserva"]')?.value || captura.razonReserva;

  const cmd = {
    importeCents: centavos,
    bucket: captura.bucket,
    categoryId: captura.categoryId,
    destinoId: captura.destinoId,
    destinoTexto: captura.destinoTexto,
    nota,
    tags: captura.tags,
    razonReserva: razon,
    usoProfesional: captura.usoProfesional,
    certificable: captura.certificable,
    relacionadaConIngreso: captura.relacionadaConIngreso,
    justificacion: captura.justificacion,
    comercioTipo: captura.comercioTipo,
    aceptaForzado: captura.forzado,
    confirmado: captura.confirmado,
    localDate: captura.localDate ?? undefined,
  };

  const r = await comandos.registrarGasto(cmd);

  if (r.faltaDestino) {
    estado.set({ captura: { ...captura, nota } });
    abrirHoja({ tipo: 'destinos', bucket: r.bucket });
    return;
  }

  if (!r.ok) {
    estado.set({ captura: { ...captura, nota, razonReserva: razon } });
    abrirHoja({ tipo: 'rechazo', veredicto: r.veredicto, sugerencia: r.sugerencia, requiere: r.requiere });
    return;
  }
  estado.set({ captura: capturaVacia(), hoja: null });
  await refrescar();

  const texto = r.aviso
    ? `${formatear(centavos)} · ${r.aviso.mensaje}`
    : r.rebasado
      ? `${formatear(centavos)} · techo rebasado`
      : `Guardado ${formatear(centavos)}`;
  brindar(texto, r.movimiento.id);
}

/** Camino unico de registro de ingresos informales. */
async function guardarIngreso(centavos, buckets) {
  if (!(centavos > 0)) return;

  const r = await comandos.registrarIngreso({ importeCents: centavos, buckets });

  if (!r.ok) {
    brindar(r.veredicto?.mensaje ?? 'No se pudo registrar.');
    return;
  }
  estado.set({
    captura: { ...capturaVacia(), modo: 'ingreso', bucketsIngreso: limpiarSeleccion(buckets) },
    hoja: null,
  });
  await refrescar();

  const destinos = ORDEN.filter((b) => r.reparto[b] > 0)
    .map((b) => `${formatear(r.reparto[b])} a ${ETIQUETAS[b]}`)
    .join(' · ');
  brindar(destinos, r.movimiento.id);
}

// =========================================================================
// Delegacion de eventos
// =========================================================================

document.addEventListener('click', async (evento) => {
  const el = evento.target.closest('[data-accion]');
  if (!el) return;

  // El velo cierra la hoja; el contenido de la hoja, no.
  if (el.dataset.accion === 'cerrar-hoja' && evento.target.closest('[data-parar]') && evento.target !== el) {
    return;
  }

  const fn = acciones[el.dataset.accion];
  if (!fn) return;
  evento.preventDefault();

  try {
    await fn(el, estado.get());
  } catch (e) {
    console.error('Acción fallida:', el.dataset.accion, e);
    estado.set({ banda: { clase: 'rojo', texto: `Algo falló: ${e.message}` } });
  }
});

// Pulsacion larga sobre una ficha: abre la lista completa de destinos.
let temporizadorLargo = null;
document.addEventListener('pointerdown', (evento) => {
  const ficha = evento.target.closest('[data-accion="elegir-bucket"]');
  if (!ficha) return;
  temporizadorLargo = setTimeout(() => {
    const s = estado.get();
    const bucket = ficha.dataset.bucket;
    estado.set({ captura: { ...s.captura, bucket } });
    abrirHoja({ tipo: destinosDe(s.ajustes, bucket).length ? 'destinos' : 'categorias', bucket });
  }, 480);
});
document.addEventListener('pointerup', () => clearTimeout(temporizadorLargo));
document.addEventListener('pointercancel', () => clearTimeout(temporizadorLargo));

// Teclado fisico, util al probar en el ordenador.
document.addEventListener('keydown', (evento) => {
  if (evento.target.matches('input, textarea, select')) return;
  const s = estado.get();
  if (/^[0-9]$/.test(evento.key)) {
    acciones.digito({ dataset: { valor: evento.key } }, s);
  } else if (evento.key === 'Backspace') {
    acciones.borrar({}, s);
  } else if (evento.key === ',' || evento.key === '.') {
    acciones.coma({}, s);
  } else if (evento.key === 'Enter') {
    raiz.querySelector('.confirmar:not([disabled])')?.click();
  } else if (evento.key === 'Escape') {
    cerrarHoja();
  }
});

// Trampa de tabulador: con una hoja abierta, el foco no se va por detras.
document.addEventListener('keydown', (evento) => {
  if (evento.key !== 'Tab' || !estado.get().hoja) return;
  const lista = enfocables();
  if (!lista.length) return;

  const primero = lista[0];
  const ultimo = lista[lista.length - 1];
  const dentro = capaHojas.contains(document.activeElement);

  if (!dentro) {
    evento.preventDefault();
    (evento.shiftKey ? ultimo : primero).focus();
  } else if (evento.shiftKey && document.activeElement === primero) {
    evento.preventDefault();
    ultimo.focus();
  } else if (!evento.shiftKey && document.activeElement === ultimo) {
    evento.preventDefault();
    primero.focus();
  }
});

// Los selectores y el buscador de las hojas viven fuera de la delegacion por
// click: escuchan cambios y entrada de texto sobre la capa de hojas.
capaHojas.addEventListener('change', async (evento) => {
  const campo = evento.target.dataset?.campo;
  if (campo === 'mesHistorial') {
    const s = estado.get();
    await mostrarHistorial({
      periodId: evento.target.value,
      bucket: s.hoja?.datos?.filtro?.bucket ?? null,
      texto: capaHojas.querySelector('[data-campo="buscaHistorial"]')?.value ?? '',
    });
  } else if (campo === 'mesInforme') {
    const informe = await repo.informe(evento.target.value);
    const disponibles = (await repo.informes()).map((i) => i.periodId);
    abrirHoja({ tipo: 'informe', informe, disponibles });
  }
});

let tecleoHistorial = null;
/**
 * Borradores de los campos de la importación bancaria.
 *
 * La hoja se vuelve a dibujar con cada cambio de estado (al volver a primer
 * plano, al sincronizar…). Sin esto, salir a copiar la dirección de la pasarela
 * y volver borraba lo escrito. Viven solo en memoria: el código de emparejar
 * nunca se guarda.
 */
const CAMPOS_CON_BORRADOR = ['pasarelaUrl', 'pasarelaCodigo', 'cpBanco', 'cpIspb', 'cpTitular', 'cpCuenta', 'bancoTexto'];
const borradores = {};

function recordarBorrador(evento) {
  const campo = evento.target.dataset?.campo;
  if (CAMPOS_CON_BORRADOR.includes(campo)) borradores[campo] = evento.target.value;
}

function restaurarBorradores() {
  for (const campo of CAMPOS_CON_BORRADOR) {
    if (borradores[campo] === undefined) continue;
    const el = capaHojas.querySelector?.(`[data-campo="${campo}"]`);
    if (el && el.value !== borradores[campo]) el.value = borradores[campo];
  }
}

function olvidarBorradores(...campos) {
  for (const c of campos) delete borradores[c];
}

capaHojas.addEventListener('input', recordarBorrador);
capaHojas.addEventListener('change', recordarBorrador);

capaHojas.addEventListener('input', (evento) => {
  if (evento.target.dataset?.campo !== 'buscaHistorial') return;
  clearTimeout(tecleoHistorial);
  const texto = evento.target.value;
  // Se espera a que pare de teclear: repintar en cada letra pierde el foco.
  tecleoHistorial = setTimeout(async () => {
    const s = estado.get();
    await mostrarHistorial({
      periodId: s.hoja?.datos?.periodId,
      bucket: s.hoja?.datos?.filtro?.bucket ?? null,
      texto,
    });
    capaHojas.querySelector('[data-campo="buscaHistorial"]')?.focus();
  }, 320);
});

estado.suscribir(render);

// Service Worker: su ausencia no puede romper la app.
/** Versión de la app que se enseña en Ajustes. Igual que VERSION de sw.js. */
export const VERSION_APP = 'v37';

let registroSW = null;
let recargaPendiente = false;

/**
 * ¿Se puede recargar sin destruir trabajo? No si hay un importe a medio
 * teclear, una hoja abierta (alta, pendiente, ajustes…) o el foco en un campo.
 */
function momentoSeguro() {
  const s = estado.get();
  if (s.cargando || s.hoja || (s.captura?.digitos ?? '') !== '') return false;
  const activo = typeof document !== 'undefined' ? document.activeElement : null;
  return !(activo && /^(INPUT|TEXTAREA|SELECT)$/.test(activo.tagName));
}

/** Actualización automática: recarga en cuanto sea seguro. */
function intentarRecarga() {
  if (!recargaPendiente) return;
  if (momentoSeguro()) {
    recargaPendiente = false;
    location.reload();
  }
}

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  const habiaControl = Boolean(navigator.serviceWorker.controller);
  // El worker nuevo toma el control solo (skipWaiting en sw.js). Si ya había
  // uno, es una versión nueva: se recarga ahora o en cuanto termines.
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!habiaControl) return;
    recargaPendiente = true;
    intentarRecarga();
  });
  estado.suscribir(() => intentarRecarga());

  navigator.serviceWorker.register('./sw.js').then((reg) => {
    registroSW = reg;
    // Versión que esperaba de antes de este cambio: se activa ya.
    if (reg.waiting && navigator.serviceWorker.controller) reg.waiting.postMessage({ type: 'ACTIVAR_AHORA' });
    const comprobar = () => reg.update().catch(() => null);
    // Al volver a primer plano y cada 30 minutos con la app abierta.
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) comprobar();
    });
    setInterval(comprobar, 30 * 60_000);
  }).catch(() => {
    /* sin service worker se sigue funcionando, solo sin precarga offline */
  });
}

arrancar().catch((e) => {
  console.error(e);
  raiz.innerHTML = `<div class="vacio" style="margin:auto">No se pudo abrir el almacén.<br><small>${esc(e.message)}</small></div>`;
});

// Expuesto para el panel del archivo de prueba.
window.__auditor = {
  get estado() { return estado; },
  get repo() { return repo; },
  get comandos() { return comandos; },
  get reloj() { return reloj; },
  refrescar,
  sustituirReloj(nuevo) {
    reloj = nuevo;
    comandos = crearComandos(repo, reloj);
  },
};
