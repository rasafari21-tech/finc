/**
 * Piezas reutilizables de la interfaz.
 *
 * Sin framework: cada funcion devuelve una cadena de HTML y los eventos se
 * resuelven por delegacion desde un unico oyente en la raiz. A esta escala es
 * mas rapido y mucho menos codigo que cualquier alternativa.
 */

import { formatear, porcentaje, MONEDA } from '../dominio/dinero.js';
import { ORDEN, ETIQUETAS } from '../dominio/buckets.js';
import { margen, nombrePeriodo } from '../dominio/periodo.js';
import { ritmoDelCiclo, diaDelCiclo } from '../dominio/ciclo.js';

/** Escapa texto que viene del usuario antes de inyectarlo en el HTML. */
export function esc(texto) {
  return String(texto ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Barra de un techo, con marca de ritmo y trama en el sobrepaso. */
export function barraTecho(periodo, bucket, fechaHoy) {
  const techo = periodo.techos[bucket] ?? 0;
  const gastado = periodo.totales[bucket] ?? 0;
  const disponible = margen(periodo, bucket);
  const rebasado = disponible < 0;
  const pct = techo > 0 ? Math.min(100, (gastado / techo) * 100) : 0;
  const ritmoPct = techo > 0 ? ritmoDelCiclo(periodo, fechaHoy) * 100 : 0;

  return `
    <button class="techo" data-accion="detalle-techo" data-bucket="${bucket}"
            aria-label="${ETIQUETAS[bucket]}: ${porcentaje(gastado, techo)} por ciento usado, ${
              techo > 0 && gastado / techo > ritmoPct / 100 ? 'por delante del' : 'por detrás del'
            } ritmo del mes">
      <span class="nombre">${ETIQUETAS[bucket]}</span>
      <span class="cifra ${rebasado ? 'rebasado' : ''}">
        <b>${formatear(Math.abs(disponible))}</b> ${rebasado ? 'de más' : 'libres'}
      </span>
      <span class="pista">
        <span class="canal">
          <span class="relleno ${rebasado ? 'rebasado' : ''}" style="width:${techo > 0 ? pct : 0}%"></span>
        </span>
        ${techo > 0 ? `<span class="marca-ritmo" style="left:${ritmoPct}%"
              title="Por aquí va el mes"></span>` : ''}
      </span>
    </button>`;
}

/**
 * Dinero real en Nubank, debajo de los techos: los techos son presupuesto;
 * esto es lo que hay de verdad (según el último refresco de Meu Pluggy).
 */
export function saldoReal(saldos) {
  if (!saldos || typeof saldos.cuentaCents !== 'number') return '';
  const cuando = saldos.fecha ? new Date(Date.parse(saldos.fecha)).toLocaleString('es', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
  const partes = [
    `<b>${formatear(saldos.cuentaCents)}</b> en la cuenta`,
    typeof saldos.caixinhasCents === 'number' ? `<b>${formatear(saldos.caixinhasCents)}</b> en Caixinhas` : '',
    saldos.tarjetaCents > 0 ? `<b>${formatear(saldos.tarjetaCents)}</b> de tarjeta` : '',
  ].filter(Boolean);
  return `
    <div class="saldo-real" style="display:flex;flex-wrap:wrap;gap:4px 10px;justify-content:space-between;font-size:13px;color:var(--tinta-2);padding:4px 4px 10px">
      <span>En Nubank: ${partes.join(' · ')}</span>
      ${cuando ? `<span style="color:var(--tinta-3)">al ${esc(cuando)}</span>` : ''}
    </div>`;
}

export function panelTechos(periodo, fechaHoy) {
  const sinTechos = ORDEN.every((b) => (periodo.techos[b] ?? 0) === 0);
  return `
    <div class="techos">${ORDEN.map((b) => barraTecho(periodo, b, fechaHoy)).join('')}</div>
    ${sinTechos
      ? `<p class="vacio" style="padding:10px 4px 14px;font-size:13.5px">
           Los techos están a cero porque este mes no ha entrado dinero todavía.<br>
           Registra un ingreso, o pon tu ingreso mensual en Ajustes para que entre solo cada día 1.
         </p>`
      : ''}`;
}

/** Teclado numerico propio: aparece al instante y no ofrece caracteres invalidos. */
export function teclado() {
  const teclas = ['1', '2', '3', '4', '5', '6', '7', '8', '9', ',', '0', '←'];
  return `<div class="teclado">${teclas
    .map((t) => {
      const accion = t === '←' ? 'borrar' : t === ',' ? 'coma' : 'digito';
      const esAccion = t === '←' || t === ',';
      return `<button class="tecla ${esAccion ? 'accion' : ''}" data-accion="${accion}" data-valor="${t}"
               aria-label="${t === '←' ? 'Borrar' : t === ',' ? 'Coma decimal' : t}">${t}</button>`;
    })
    .join('')}</div>`;
}

/** Cuatro fichas de techo con el margen restante debajo. */
export function fichasBucket(periodo, seleccionado) {
  return `<div class="fichas">${ORDEN.map((b) => {
    const restante = margen(periodo, b);
    return `
      <button class="ficha" data-accion="elegir-bucket" data-bucket="${b}"
              aria-pressed="${seleccionado === b}">
        ${ETIQUETAS[b]}
        <span class="restante">${restante < 0 ? '−' : ''}${formatear(Math.abs(restante))}</span>
      </button>`;
  }).join('')}</div>`;
}

/**
 * Fichas de ingreso: multiseleccion con el reparto en vivo.
 *
 * Misma fila que las fichas de gasto, pero aqui se pueden marcar varias y cada
 * una enseña cuanto le tocaria ahora mismo. Asi la subdivision se ve antes de
 * guardar, no despues.
 */
export function fichasIngreso(seleccionadas, reparto) {
  return `<div class="fichas">${ORDEN.map((b) => {
    const marcado = seleccionadas.includes(b);
    const toca = reparto?.[b] ?? 0;
    return `
      <button class="ficha" data-accion="alternar-ingreso" data-bucket="${b}"
              aria-pressed="${marcado}">
        ${ETIQUETAS[b]}
        <span class="restante">${marcado ? (toca > 0 ? formatear(toca) : '—') : '·'}</span>
      </button>`;
  }).join('')}</div>`;
}

/** Visor del importe, con el texto de ayuda contextual debajo. */
export function visor(digitos, pista, modo, moneda = MONEDA, conDetalles = false, captura = null) {
  const texto = digitos === '' ? '0' : digitos;
  const hayNota = Boolean(captura?.nota?.trim());
  const otraFecha = Boolean(captura?.localDate);
  const marcado = hayNota || otraFecha;

  return `
    <div class="visor">
      ${conDetalles
        ? `<button class="detalles ${marcado ? 'puesto' : ''}" data-accion="ver-detalles"
                   aria-label="Nota y fecha del gasto">
             ${otraFecha ? esc(captura.localDate.slice(8)) + '/' + esc(captura.localDate.slice(5, 7)) : '✎'}
             ${hayNota ? '<span class="punto" aria-hidden="true"></span>' : ''}
           </button>`
        : ''}
      <span class="cifra-visor">
        <span class="importe ${digitos === '' ? 'vacio' : ''}">${modo === 'ingreso' ? '+' : ''}${esc(moneda)}${esc(texto)}</span>
        <span class="pista-txt">${esc(pista ?? '')}</span>
      </span>
    </div>`;
}

export function filaMovimiento(mov, categorias, tocable = false) {
  const cat = categorias?.[mov.categoryId]?.nombre ?? (mov.tipo === 'ingreso' ? 'Ingreso' : 'Sin categoría');
  const signo = mov.tipo === 'ingreso' ? 'pos' : '';
  const etiqueta = tocable ? 'button' : 'div';
  const atributos = tocable
    ? ` data-accion="ver-movimiento" data-id="${esc(mov.id)}" class="fila tocable"`
    : ' class="fila"';
  return `
    <${etiqueta}${atributos}>
      <span class="t">${esc(cat)}</span>
      <span class="v ${signo}">${mov.tipo === 'ingreso' ? '+' : ''}${formatear(mov.importeCents)}</span>
      <span class="s">${esc(mov.localDate)} · ${esc(ETIQUETAS[mov.bucket] ?? (mov.tipo === 'ingreso' ? 'repartido' : '—'))}${
        mov.nota ? ` · ${esc(mov.nota.slice(0, 40))}` : ''
      }${mov.origen === 'nubank' ? ' · <span class="marca-banco">Nubank</span>' : ''}</span>
    </${etiqueta}>`;
}

export function cabecera(periodo, estado) {
  // Día del ciclo: con un adelanto (D14) el mes puede empezar antes del día 1.
  const { dia, total: dias } = diaDelCiclo(periodo, estado.fecha);
  const hayAlerta = Boolean(estado.diagnostico) || Boolean(estado.sobrantePendiente);

  return `
    <header class="cabecera">
      <span class="titulo">
        <span class="periodo">${esc(nombrePeriodo(periodo.id))}</span>
        <span class="sub">día ${dia} de ${dias}</span>
      </span>
      <span class="iconos">
        <button class="icono" data-accion="ver-historial" aria-label="Movimientos">☰</button>
        <button class="icono" data-accion="ver-informe" aria-label="Informe de cierre">▤</button>
        <button class="icono ${hayAlerta ? 'alerta' : ''}" data-accion="ver-sobrante" aria-label="Lo que te sobra">◈</button>
        <button class="icono" data-accion="ver-ajustes" aria-label="Ajustes">⚙</button>
      </span>
    </header>`;
}

export function avisoDiagnostico(dx) {
  if (!dx?.alerta) return '';
  const a = dx.alerta;
  return `
    <div class="aviso rojo">
      <strong>${esc(a.titular)}</strong>
      ${esc(a.evidencia)}
      <div class="acciones">
        <button class="principal" data-accion="ver-diagnostico">Ver propuesta</button>
      </div>
    </div>`;
}

/**
 * Aviso del sobrante (§11). Dos momentos: la vispera del cierre, avisando de
 * lo que va a quedar libre, y despues del cierre, cuando ya hay una cifra
 * cerrada esperando destino.
 */
export function avisoSobrante(estado) {
  const pendiente = estado.sobrantePendiente;
  if (pendiente) {
    return `
      <div class="aviso verde">
        <strong>Te sobraron ${formatear(pendiente.sobranteCents)} en ${esc(nombrePeriodo(pendiente.periodId))}.</strong>
        Puedes invertirlos o destinarlos a tu reserva.
        <div class="acciones">
          <button class="principal" data-accion="ver-sobrante">Decidir</button>
        </div>
      </div>`;
  }

  const s = estado.sobrante;
  if (s?.vispera && s.hay) {
    return `
      <div class="aviso ambar">
        <strong>Se acaba el mes.</strong>
        Te han quedado ${formatear(s.sobranteCents)} libres. Puedes invertirlos o destinarlos a tu reserva.
        <div class="acciones">
          <button class="principal" data-accion="ver-sobrante">Ver</button>
        </div>
      </div>`;
  }
  return '';
}

export { formatear, ETIQUETAS, ORDEN };

/**
 * Avisos de la importación bancaria. Solo aparecen cuando hay algo que hacer:
 * movimientos que esperan tu decisión, una reposición de Caixinha o una
 * conexión que necesita atención.
 */
export function avisosBanco(banco) {
  if (!banco) return '';
  const partes = [];
  const c = banco.conexion;

  if (c?.estado === 'REQUIERE_AUTORIZACION') {
    partes.push(`
      <div class="aviso rojo">
        <strong>Nubank necesita una nueva autorización.</strong>
        Renuévala en meu.pluggy.ai; hasta entonces no llegan movimientos nuevos.
        <div class="acciones"><button class="principal" data-accion="ver-ajustes">Ver estado</button></div>
      </div>`);
  } else if (banco.ultimoError && banco.emparejado) {
    const soloAviso = banco.ultimoError.codigo === 'SOBRES_ILEGIBLES';
    partes.push(`
      <div class="aviso ${soloAviso ? 'ambar' : 'rojo'}">
        <strong>${soloAviso ? 'Sincronizado, con un aviso.' : 'No se pudo sincronizar con Nubank.'}</strong>
        ${esc(TEXTO_ERROR[banco.ultimoError.codigo] ?? 'Se reintentará solo.')}
        ${banco.ultimoError.detalle ? `<br><small style="color:var(--tinta-3)">Detalle: ${esc(banco.ultimoError.detalle)}</small>` : ''}
        <div class="acciones"><button class="principal" data-accion="banco-sincronizar">Reintentar</button></div>
      </div>`);
  }

  if (banco.pendientes > 0) {
    const n = banco.pendientes;
    partes.push(`
      <div class="aviso ambar">
        <strong>${n === 1 ? 'Un movimiento de Nubank necesita' : `${n} movimientos de Nubank necesitan`} que lo${n === 1 ? '' : 's'} clasifiques.</strong>
        Ninguna regla ${n === 1 ? 'lo' : 'los'} reconoce con seguridad, así que no se ha${n === 1 ? '' : 'n'} contado todavía.
        <div class="acciones"><button class="principal" data-accion="banco-pendiente">Clasificar</button></div>
      </div>`);
  }

  if (banco.reposicion) {
    partes.push(`
      <div class="aviso ambar">
        <strong>${esc(banco.reposicion.texto)}</strong>
        Lo próximo que guardes en la Caixinha lo irá reponiendo primero.
      </div>`);
  }

  return partes.join('');
}

export const TEXTO_ERROR = {
  SIN_RED: 'Sin conexión a internet. Se reintentará al volver la red.',
  NO_AUTORIZADO: 'La pasarela no reconoce este iPhone. Vuelve a emparejarlo en Ajustes.',
  SIN_PASARELA: 'Falta emparejar la pasarela en Ajustes.',
  SOBRE_CAMBIADO: 'Un movimiento llegó alterado y se ha descartado por seguridad.',
  SOBRES_ILEGIBLES: 'Algún movimiento llegó cifrado para otra clave y se ha saltado. Si falta algo, vuelve a emparejar este iPhone.',
};

