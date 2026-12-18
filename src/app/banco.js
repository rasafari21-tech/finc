/**
 * Comandos bancarios: de la bandeja al libro de FINC (Fase 7).
 *
 * El banco no escribe en el libro: propone. Cada movimiento importado pasa por
 * el clasificador bancario (dominio/banco) y, si tiene destino claro, entra por
 * la MISMA puerta que uno manual (comandos.registrarGasto / registrarIngreso),
 * con las reglas núcleo de FINC juzgándolo. Si algo exige tu decisión, queda
 * «pendiente» y FINC te pregunta.
 *
 * Decisiones: D3 (auto solo si es inequívoco), D5 (ingresos), D8 (mes cerrado →
 * mes abierto), D9 (internos), D11 (reposiciones), D13 (importar al libro solo
 * desde el inicio del mes en que se emparejó).
 */

import { crearClasificador, quienEs } from '../dominio/banco/clasificar.js';
import { registrarRescate, resolverAporte, elegirCaixinha, recordatorio, totalPendiente } from '../dominio/banco/reposiciones.js';
import { normalizarConfiguracion, configuracionPorDefecto, ISPB_CAIXA, VERSION_RECONSTRUCCION, RESCATES_SE_DECLARAN_DESDE } from '../dominio/banco/propios.js';
import { normalizarTexto, soloDigitos } from '../dominio/predicados.js';
import { periodoDeFecha, anteriorPeriodo, siguientePeriodo, diaDeFecha } from '../dominio/periodo.js';
import { DIA_ADELANTO_POR_DEFECTO, ORDEN_LLENADO_POR_DEFECTO, metasDe } from '../dominio/ciclo.js';
import { formatear } from '../dominio/dinero.js';
import { destinosDe } from '../dominio/destinos.js';
import { POR_ID as CATEGORIAS } from '../dominio/categorias.js';

export { VERSION_RECONSTRUCCION };

/** D19: un ingreso desde este importe es parte del ingreso base (llena metas); por debajo, informal. */
export const UMBRAL_INGRESO_BASE = 10_000;

/** Para qué puedes usar un rescate de Caixinha que no vas a reponer (D17). */
export const USOS_RESCATE = ['ESENCIALES', 'INVERSION', 'RESERVA', 'RECOMPENSAS'];

/** D23: de qué Caixinha puede salir un rescate que gastaste. */
export const ORIGENES_RESCATE = ['INVERSION', 'RESERVA', 'RECOMPENSAS'];
const opcionesRescate = () => ORIGENES_RESCATE.map((bucket) => ({ bucket }));

/** Estados de la bandeja que ya no esperan nada. */
export const ESTADOS_FINALES = ['contabilizado', 'interno', 'liquidacion', 'rescate', 'reposicion', 'conciliado', 'descartado', 'historico', 'eliminado'];

/** Campos cuyo cambio NO afecta al libro: solo estado del proveedor y factura. */
const CAMPOS_INFORMATIVOS = ['estado', 'tarjeta', 'categoriaProveedor', 'comercio', 'fechaISO'];

function diaMes(fecha) {
  const [, m, d] = fecha.split('-');
  return `${d}/${m}`;
}

function soloRelevante(mov) {
  const copia = { ...mov };
  for (const k of CAMPOS_INFORMATIVOS) delete copia[k];
  delete copia.huella;
  return JSON.stringify(copia);
}

export function crearBanco(repo, comandos, reloj) {
  async function estado() {
    const e = await repo.estadoBanco();
    return { ...e, config: normalizarConfiguracion(e.config ?? configuracionPorDefecto()), deudas: e.deudas ?? [] };
  }

  async function clasificador() {
    const e = await estado();
    const ajustes = await repo.ajustes();
    return crearClasificador(e.config, { destinos: ajustes?.destinos });
  }

  function anotar(reg, a, motivo, extra = {}) {
    return {
      ...reg,
      ...extra,
      estado: a,
      motivo: motivo ?? null,
      actualizadoEn: reloj.ahora(),
      historial: [...(reg.historial ?? []), { ts: reloj.ahora(), de: reg.estado ?? null, a, motivo: motivo ?? null }].slice(-20),
    };
  }

  /** Fecha desde la que se importa al libro (D13). Se fija la primera vez. */
  async function importarDesde() {
    const e = await repo.estadoBanco();
    if (e.importarDesde) return e.importarDesde;
    const desde = `${reloj.periodo()}-01`;
    await repo.guardarEstadoBanco({ importarDesde: desde });
    return desde;
  }

  /**
   * Dónde y cuándo se anota un movimiento del banco (D8).
   * Si su mes es el abierto, con su fecha real; si no, en el abierto con nota.
   */
  async function ubicacion(mov) {
    const abierto = await comandos.periodoActual();
    const ts = Date.parse(mov.fechaISO);
    const delAbierto = periodoDeFecha(mov.localDate) === abierto.id || (abierto.inicio && mov.localDate >= abierto.inicio);
    if (delAbierto && Number.isFinite(ts) && ts <= reloj.ahora()) {
      return { ts, localDate: mov.localDate, periodId: abierto.id, fechaReal: null, nota: '' };
    }
    return {
      ts: reloj.ahora(),
      localDate: reloj.fecha(),
      periodId: abierto.id,
      fechaReal: mov.localDate,
      nota: `Corresponde al ${diaMes(mov.localDate)}`,
    };
  }

  /**
   * En los techos que usan destinos (Inversión, Recompensas), FINC exige uno.
   * Si la regla dio categoría pero no destino, se usa el destino «Otro» de ese
   * techo con la categoría y el comercio como texto: es la convención de FINC
   * para lo que no tiene destino propio. Reserva tiene destino único y
   * registrarGasto lo pone solo. Sin destino «Otro», se pregunta.
   */
  async function conDestino(bucket, datos, mov) {
    if (datos.destinoId) return datos;
    const ajustes = await repo.ajustes();
    const lista = destinosDe(ajustes, bucket);
    if (lista.length <= 1) return datos;
    const otro = lista.find((d) => d.pideTexto);
    if (!otro) return datos;
    const etiqueta = CATEGORIAS[datos.categoryId]?.nombre;
    const quien = (mov.comercio?.nombre || mov.contraparte?.nombre || mov.descripcion || '').trim();
    return { ...datos, destinoId: otro.id, destinoTexto: [etiqueta, quien].filter(Boolean).join(': ').slice(0, 80) || 'Importado' };
  }

  function notaDe(mov, extra = '') {
    const base = (quienEs(mov) || mov.descripcion || '').trim();
    return [base, extra].filter(Boolean).join(' · ').slice(0, 140);
  }

  // =======================================================================
  // Recibir de la pasarela
  // =======================================================================

  /**
   * Guarda lo que llega de la pasarela, ya descifrado. Idempotente: recibir lo
   * mismo dos veces no cambia nada. Devuelve cuántos quedaron por procesar.
   *
   * @param {Array<{seq, idExterno, eliminado, mov}>} entradas
   */
  async function recibir(entradas) {
    let nuevos = 0;
    let cambios = 0;
    for (const e of entradas) {
      const previo = await repo.bancoRegistro(e.idExterno);

      if (e.eliminado) {
        if (!previo || previo.estado === 'eliminado') continue;
        cambios += 1;
        await repo.guardarBanco(await alDesaparecer(previo, e.seq));
        continue;
      }

      const mov = e.mov;
      if (!previo) {
        nuevos += 1;
        await repo.guardarBanco({ idExterno: e.idExterno, seq: e.seq, mov, estado: 'nuevo', movementId: null, historial: [], recibidoEn: reloj.ahora() });
        continue;
      }

      // Reaparece algo que el banco había dejado de devolver: vuelve a procesarse
      // (si lo eliminaste tú, se respeta).
      if (previo.estado === 'eliminado' && previo.decididoPor !== 'usuario') {
        cambios += 1;
        await repo.guardarBanco(anotar({ ...previo, seq: e.seq, mov, movementId: null }, 'nuevo', 'REAPARECIDO'));
        continue;
      }

      if (JSON.stringify(previo.mov) === JSON.stringify(mov)) continue;
      cambios += 1;
      await repo.guardarBanco(await alCambiar(previo, mov, e.seq));
    }
    return { nuevos, cambios };
  }

  /** El banco dejó de devolverlo. */
  async function alDesaparecer(previo, seq) {
    if (previo.estado === 'contabilizado' && previo.movementId && !previo.editadoManual) {
      const r = await comandos.anularMovimiento(previo.movementId, { porEdicion: true });
      if (r.ok) return anotar({ ...previo, seq, movementId: null }, 'eliminado', 'ELIMINADO_POR_EL_BANCO');
      return anotar({ ...previo, seq }, 'conflicto', 'ELIMINADO_EN_MES_CERRADO');
    }
    if (previo.estado === 'contabilizado' || previo.estado === 'conciliado') {
      return anotar({ ...previo, seq }, 'conflicto', 'ELIMINADO_POR_EL_BANCO');
    }
    return anotar({ ...previo, seq }, 'eliminado', 'ELIMINADO_POR_EL_BANCO');
  }

  /** El banco cambió algo de un movimiento ya conocido. */
  async function alCambiar(previo, mov, seq) {
    const relevante = soloRelevante(previo.mov) !== soloRelevante(mov);

    // Aún no está en el libro: se reprocesa con los datos nuevos.
    if (!['contabilizado', 'conciliado'].includes(previo.estado) || previo.estado === 'eliminado') {
      if (ESTADOS_FINALES.includes(previo.estado) && !relevante) return { ...previo, seq, mov };
      if (previo.estado === 'descartado') return { ...previo, seq, mov };
      return anotar({ ...previo, seq, mov, movementId: null }, 'nuevo', 'CAMBIADO_POR_EL_BANCO');
    }

    // En el libro, pero solo cambió el estado (pendiente → confirmado) o la factura.
    if (!relevante) return anotar({ ...previo, seq, movAnterior: previo.mov, mov }, previo.estado, 'ESTADO_ACTUALIZADO');

    // Cambió el importe u otro dato que afecta al libro. La edición manual manda.
    if (previo.editadoManual || previo.estado === 'conciliado') {
      return anotar({ ...previo, seq, movAnterior: previo.mov, mov }, 'conflicto', 'CAMBIO_SOBRE_EDICION_MANUAL');
    }
    if (previo.mov.importeCents !== mov.importeCents && previo.movementId) {
      const r = await comandos.editarMovimiento(previo.movementId, { importeCents: mov.importeCents, confirmado: true });
      if (r.ok) {
        // editarMovimiento marcó la edición como manual; aquí fue el banco.
        const tras = await repo.bancoRegistro(previo.idExterno);
        return anotar({ ...(tras ?? previo), seq, mov, movementId: r.movimiento.id, editadoManual: false }, 'contabilizado', 'IMPORTE_ACTUALIZADO_POR_EL_BANCO');
      }
    }
    return anotar({ ...previo, seq, movAnterior: previo.mov, mov }, 'conflicto', 'CAMBIADO_POR_EL_BANCO');
  }

  // =======================================================================
  // Procesar la bandeja
  // =======================================================================

  /** Movimientos manuales del periodo abierto que aún no están enlazados. */
  async function manualesLibres() {
    const abierto = await comandos.periodoActual();
    const movs = await repo.movimientos({ periodId: abierto.id });
    const enlazados = new Set((await repo.bancoTodos()).map((r) => r.movementId).filter(Boolean));
    return movs.filter((m) => (m.origen ?? 'manual') === 'manual' && !m.externalRef && !enlazados.has(m.id));
  }

  /**
   * ¿Apuntaste a mano este mismo movimiento? Mismo tipo (gasto/ingreso), mismo
   * importe y fecha a ±2 días, entre lo manual del mes abierto que aún no está
   * enlazado con el banco. Nunca se decide solo: se pregunta.
   */
  async function candidatosManuales(mov, { excluir = [] } = {}) {
    const tipo = mov.sentido === 'credito' ? 'ingreso' : 'gasto';
    const dias = (a, b) => Math.abs(Date.parse(`${a}T12:00:00Z`) - Date.parse(`${b}T12:00:00Z`)) / 86_400_000;
    return (await manualesLibres())
      .filter((m) => m.tipo === tipo && m.importeCents === mov.importeCents && m.localDate && dias(m.localDate, mov.localDate) <= 2 && !excluir.includes(m.id))
      .map((m) => ({ id: m.id, importeCents: m.importeCents, localDate: m.localDate, bucket: m.bucket ?? null, categoryId: m.categoryId ?? null, destinoId: m.destinoId ?? null, destinoTexto: m.destinoTexto ?? null, nota: m.nota ?? '' }));
  }

  /**
   * Posible duplicado: otro registro con la misma huella que ya entró al libro.
   * Solo cuando el banco pudo haber cambiado el id: si uno de los dos estaba
   * pendiente o el otro desapareció. Dos movimientos confirmados con id
   * distinto son dos compras reales (dos cafés iguales el mismo día).
   */
  async function duplicadoDe(reg) {
    const todos = await repo.bancoTodos();
    return todos.find((o) => {
      if (o.idExterno === reg.idExterno || o.mov?.huella !== reg.mov.huella) return false;
      if (!['contabilizado', 'conciliado', 'eliminado'].includes(o.estado)) return false;
      return reg.mov.estado === 'pendiente' || o.mov.estado === 'pendiente' || o.estado === 'eliminado' || o.mov.eliminado;
    }) ?? null;
  }

  async function registrarEnLibro(reg, c, base) {
    const mov = reg.mov;
    const donde = await ubicacion(mov);
    const comun = {
      importeCents: mov.importeCents,
      ts: donde.ts,
      localDate: donde.localDate,
      periodId: donde.periodId,
      nota: c.etiqueta ? `${c.etiqueta}${donde.nota ? ` · ${donde.nota}` : ''}` : notaDe(mov, donde.nota),
      origen: 'nubank',
      externalRef: reg.idExterno,
      fechaReal: donde.fechaReal,
      ...base,
    };

    if (c.accion === 'gasto') {
      const datos = await conDestino(c.bucket, { categoryId: c.categoryId, destinoId: c.destinoId }, mov);
      const r = await comandos.registrarGasto({ ...comun, bucket: c.bucket, ...datos });
      if (r.ok) return anotar(reg, 'contabilizado', c.ruleId, { movementId: r.movimiento.id, clasificacion: c });
      // D3: si una regla núcleo pide algo, decide el usuario.
      return anotar(reg, 'pendiente', r.faltaDestino ? 'FALTA_DESTINO' : `REGLA_${r.veredicto?.ruleId ?? 'NUCLEO'}`, {
        clasificacion: c,
        veredicto: r.veredicto ? { tipo: r.veredicto.tipo, ruleId: r.veredicto.ruleId, mensaje: r.veredicto.mensaje, porque: r.veredicto.porque, bucketDestino: r.veredicto.bucketDestino } : null,
        requiere: r.requiere ?? null,
      });
    }

    // D19: 100 o más es ingreso base (llena las metas del mes); menos de 100 y
    // los reembolsos son informales (Esenciales y Reserva por defecto).
    const fueraDeMeta = c.accion === 'reembolso' || mov.importeCents < UMBRAL_INGRESO_BASE;
    const r = await comandos.registrarIngreso({ ...comun, categoryId: c.categoryId ?? 'otro-ingreso', fueraDeMeta });
    if (r.ok) return anotar(reg, 'contabilizado', c.ruleId, { movementId: r.movimiento.id, clasificacion: c });
    return anotar(reg, 'pendiente', 'INGRESO_RECHAZADO', { clasificacion: c });
  }

  /**
   * Nubank no dice a qué Caixinha fue un aporte: se deduce de tus metas del
   * mes (dominio/banco/reposiciones.elegirCaixinha). Si sale una sola, se
   * apunta como gasto de ese techo con su destino; si no, se pregunta.
   */
  async function aporteAutomatico(reg, restoCents, destinos) {
    const mov = reg.mov;
    const ajustes = (await repo.ajustes()) ?? {};
    const periodo = await comandos.periodoActual();
    const base = ajustes.ciclo?.metaCents || ajustes.ingresoNormal?.montoCents || 0;
    const metas = base ? metasDe(base, periodo.pesos ?? ajustes.pesos ?? {}) : {};
    const enviado = {};
    for (const m of await repo.movimientos({ periodId: periodo.id })) {
      if (m.tipo === 'gasto' && destinos.some((d) => d.bucket === m.bucket && d.destinoId === m.destinoId)) enviado[m.bucket] = (enviado[m.bucket] ?? 0) + m.importeCents;
    }
    const margenes = {};
    for (const b of Object.keys(periodo.techos ?? {})) margenes[b] = (periodo.techos[b] ?? 0) - (periodo.totales?.[b] ?? 0);
    const eleccion = elegirCaixinha({ importeCents: restoCents, destinos, metas, enviado, margenes, orden: ajustes.ciclo?.orden ?? ORDEN_LLENADO_POR_DEFECTO });
    if (!eleccion) return null;

    const donde = await ubicacion(mov);
    const libre = Math.max(0, margenes[eleccion.bucket] ?? 0);
    const r = await comandos.registrarGasto({
      importeCents: restoCents,
      bucket: eleccion.bucket,
      destinoId: eleccion.destinoId,
      ts: donde.ts,
      localDate: donde.localDate,
      periodId: donde.periodId,
      nota: ['Aporte a Caixinha', donde.nota].filter(Boolean).join(' · '),
      origen: 'nubank',
      externalRef: reg.idExterno,
      fechaReal: donde.fechaReal,
    });
    if (!r.ok) return null;
    await deEsenciales(r.movimiento.id, eleccion.bucket, restoCents - libre);
    return { ...eleccion, movementId: r.movimiento.id };
  }

  /** D19: lo que una Caixinha recibe por encima de su techo sale de Esenciales. */
  async function deEsenciales(movementId, bucket, centavos) {
    if (centavos > 0 && bucket !== 'ESENCIALES') await comandos.trasladarTecho({ movementId, desde: 'ESENCIALES', hacia: bucket, centavos });
  }

  /** D17/D18: un rescate que no se repone suma su dinero al techo elegido. */
  async function usarRescate(reg, uso, motivo, extra = {}) {
    const mov = reg.mov;
    const donde = await ubicacion(mov);
    const r = await comandos.registrarIngreso({
      importeCents: mov.importeCents,
      categoryId: 'otro-ingreso',
      buckets: [uso],
      fueraDeMeta: true,
      ts: donde.ts,
      localDate: donde.localDate,
      periodId: donde.periodId,
      nota: ['Rescate de Caixinha', donde.nota].filter(Boolean).join(' · '),
      origen: 'nubank',
      externalRef: reg.idExterno,
      fechaReal: donde.fechaReal,
    });
    if (!r.ok) return { error: r };
    return { hecho: anotar(reg, 'contabilizado', motivo, { movementId: r.movimiento.id, uso, ...extra }) };
  }

  async function procesarUno(reg, cl, desde) {
    const mov = reg.mov;

    // D13: lo anterior a la fecha de inicio es historial, no toca los techos.
    if (mov.localDate < desde) return anotar(reg, 'historico', 'ANTERIOR_AL_INICIO');

    const dup = await duplicadoDe(reg);
    if (dup) return anotar(reg, 'pendiente', 'POSIBLE_DUPLICADO', { duplicadoDe: dup.idExterno });

    const c = cl.clasificar(mov);

    switch (c.accion) {
      case 'interno':
      case 'liquidacion':
        return anotar(reg, c.accion, c.ruleId, { clasificacion: c });

      case 'rescate': {
        // D17: cada rescate se declara (reponer o usarlo para algo). Los del
        // mes en que se activó esto no cuentan (D18).
        const desdeR = await rescatesDesde();
        if (!desdeR || mov.localDate < desdeR) {
          // Este mes no se pregunta: ese dinero volvió a la cuenta y se gastó (D19).
          const u = await usarRescate(reg, 'ESENCIALES', 'RESCATE_ESTE_MES_A_ESENCIALES', { clasificacion: c });
          return u.hecho ?? anotar(reg, 'pendiente', 'DECLARAR_RESCATE', { clasificacion: c, opciones: opcionesRescate() });
        }
        return anotar(reg, 'pendiente', 'DECLARAR_RESCATE', { clasificacion: c, opciones: opcionesRescate() });
      }

      case 'aporte': {
        const e = await estado();
        const r = resolverAporte({ aporte: mov, deudas: e.deudas, manuales: await manualesLibres(), destinosCaixinha: e.config.caixinha.destinos });
        await repo.guardarEstadoBanco({ deudas: r.deudas });
        const extra = { clasificacion: c, reposicionCents: r.reposicionCents, restoCents: r.restoCents };
        if (r.resultado.tipo === 'reposicion') return anotar(reg, 'reposicion', c.ruleId, extra);
        if (r.resultado.tipo === 'enlazar') {
          // Lo apuntaste tú: si esa Caixinha quedó por encima de su techo, lo
          // de más sale de Esenciales (D19), igual que un aporte automático.
          const p = await comandos.periodoActual();
          const b = r.resultado.bucket;
          const deMas = Math.min(r.restoCents, Math.max(0, (p.totales?.[b] ?? 0) - (p.techos?.[b] ?? 0)));
          await deEsenciales(r.resultado.movementId, b, deMas);
          return anotar(reg, 'conciliado', 'ENLAZADO_CON_MANUAL', { ...extra, movementId: r.resultado.movementId });
        }
        if (r.resultado.motivo === 'ELEGIR_CAIXINHA') {
          const auto = await aporteAutomatico(reg, r.restoCents, e.config.caixinha.destinos);
          if (auto) return anotar(reg, 'contabilizado', `CAIXINHA_${auto.regla}`, { ...extra, movementId: auto.movementId, caixinha: { bucket: auto.bucket, destinoId: auto.destinoId, regla: auto.regla } });
        }
        return anotar(reg, 'pendiente', r.resultado.motivo, { ...extra, opciones: r.resultado.opciones, candidatos: r.resultado.candidatos });
      }

      case 'adelanto': {
        // D14: el sueldo llega desde Caixa. Si cae en los últimos días del mes
        // y el ciclo está activo, el mes siguiente empieza hoy. Después entra
        // como ingreso y llena las metas en el orden elegido.
        const ajustes = await repo.ajustes();
        if (ajustes?.ciclo?.activo) await comandos.iniciarCicloAnticipado(mov.localDate);
        const comoIngreso = { ...c, accion: 'ingreso', categoryId: 'nomina', etiqueta: 'Adelanto de sueldo (Caixa)' };
        if (!reg.ignorarManual) {
          const cand = await candidatosManuales(mov, { excluir: reg.manualesDescartados ?? [] });
          if (cand.length) return anotar(reg, 'pendiente', 'POSIBLE_MANUAL', { clasificacion: comoIngreso, candidatos: cand.map((x) => x.id), candidatosInfo: cand });
        }
        return registrarEnLibro(reg, comoIngreso, {});
      }

      case 'nomina': {
        const abierto = await comandos.periodoActual();
        const movs = await repo.movimientos({ periodId: abierto.id });
        const normal = movs.find((m) => m.origen === 'ingreso-normal');
        const enlazado = normal && (await repo.bancoPorMovimiento(normal.id));
        if (normal && !enlazado && normal.importeCents === mov.importeCents) {
          return anotar(reg, 'conciliado', c.ruleId, { clasificacion: c, movementId: normal.id });
        }
        return anotar(reg, 'pendiente', normal ? 'NOMINA_IMPORTE_DISTINTO' : 'NOMINA_SIN_INGRESO_NORMAL', { clasificacion: c });
      }

      case 'gasto':
      case 'ingreso':
      case 'reembolso': {
        if (!reg.ignorarManual) {
          const cand = await candidatosManuales(mov, { excluir: reg.manualesDescartados ?? [] });
          if (cand.length) return anotar(reg, 'pendiente', 'POSIBLE_MANUAL', { clasificacion: c, candidatos: cand.map((x) => x.id), candidatosInfo: cand });
        }
        return registrarEnLibro(reg, c, {});
      }

      default: {
        if (!reg.ignorarManual) {
          const cand = await candidatosManuales(mov, { excluir: reg.manualesDescartados ?? [] });
          if (cand.length) return anotar(reg, 'pendiente', 'POSIBLE_MANUAL', { clasificacion: c, candidatos: cand.map((x) => x.id), candidatosInfo: cand });
        }
        // D21: una salida que ninguna regla reconoce entra en Esenciales como
        // «Otros», sin preguntar (Esenciales se ancla al saldo real del banco).
        if (mov.sentido === 'debito' && (c.motivo ?? 'SIN_REGLA') === 'SIN_REGLA' && (await estado()).config.salidasSinReglaAEsenciales) {
          return registrarEnLibro(reg, { ...c, accion: 'gasto', bucket: 'ESENCIALES', categoryId: 'otros-esenciales', ruleId: 'SIN_REGLA_A_ESENCIALES' }, {});
        }
        return anotar(reg, 'pendiente', c.motivo ?? 'SIN_REGLA', { clasificacion: c });
      }
    }
  }

  /**
   * Desde qué fecha cuentan los rescates de Caixinha. Al activar esto se fija
   * el periodo siguiente (D18: «este mes no lo contamos»); la fecha exacta es
   * el inicio de ese periodo cuando se abre. Sin nada fijado, cuentan todos.
   * @returns {Promise<string|null>} YYYY-MM-DD, o null si aún no cuentan
   */
  async function rescatesDesde() {
    const e = await repo.estadoBanco();
    if (e.rescatesDesde) return e.rescatesDesde;
    if (!e.rescatesDesdePeriodo) return '0000-01-01';
    const abierto = await comandos.periodoActual();
    if (abierto.id < e.rescatesDesdePeriodo) return null;
    const fecha = abierto.inicio ?? `${abierto.id}-01`;
    await repo.guardarEstadoBanco({ rescatesDesde: fecha });
    return fecha;
  }

  /**
   * D21: Esenciales «libres» = exactamente el saldo de tu cuenta en Nubank
   * (último refresco). Un ajuste por periodo, ligado a un id fijo, que se
   * rehace cada vez: solo queda el último.
   */
  async function ajustarAlBanco() {
    const e = await repo.estadoBanco();
    const cuenta = e.saldos?.cuentaCents;
    if (typeof cuenta !== 'number') return null;
    const periodo = await comandos.periodoActual();
    const id = `ajuste-banco:${periodo.id}`;
    const previas = (await repo.asignaciones(periodo.id)).filter((a) => a.movementId === id);
    const yaAjustado = previas.reduce((t, a) => t + a.centavos, 0);
    const sinAjuste = (periodo.techos.ESENCIALES ?? 0) - yaAjustado - (periodo.totales.ESENCIALES ?? 0);
    // Lo que apuntaste a mano DESPUÉS del último refresco de Nubank aún no está
    // en ese saldo: se descuenta (o se suma) para no borrarlo hasta que llegue.
    const corte = Date.parse(e.saldos.fecha ?? '') || 0;
    const enlazados = new Set((await repo.bancoTodos()).map((r) => r.movementId).filter(Boolean));
    let pendienteDelBanco = 0;
    for (const m of await repo.movimientos({ periodId: periodo.id })) {
      if ((m.origen ?? 'manual') !== 'manual' || m.externalRef || enlazados.has(m.id) || !(m.ts > corte)) continue;
      pendienteDelBanco += m.tipo === 'ingreso' ? -m.importeCents : m.importeCents;
    }
    const delta = cuenta - pendienteDelBanco - sinAjuste;
    if (delta === yaAjustado) return { deltaCents: delta, cambiado: false };
    const techos = { ...periodo.techos, ESENCIALES: (periodo.techos.ESENCIALES ?? 0) - yaAjustado + delta };
    await repo.agregarAsignaciones({
      borrar: previas.map((a) => a.id),
      asignaciones: delta ? [{ movementId: id, bucket: 'ESENCIALES', centavos: delta, motivo: 'ajuste-banco' }] : [],
      periodo: { ...periodo, techos },
      evento: { tipo: 'AJUSTE_AL_BANCO', periodId: periodo.id, detalle: { deltaCents: delta } },
    });
    return { deltaCents: delta, cambiado: true };
  }

  /** Procesa lo nuevo de la bandeja, en orden de llegada. */
  async function procesar() {
    const cl = await clasificador();
    const desde = await importarDesde();
    // Aportes que esperaban «¿a qué Caixinha?» se reintentan: ahora FINC lo
    // deduce solo. Lo que ya decidiste tú no se toca.
    const sinCaixinha = (await repo.bancoPorEstado('pendiente')).filter((r) => r.motivo === 'ELEGIR_CAIXINHA' && r.decididoPor !== 'usuario');
    sinCaixinha.sort((a, b) => (a.mov.localDate < b.mov.localDate ? -1 : a.mov.localDate > b.mov.localDate ? 1 : 0));
    // Por fecha: la Caixinha de un aporte depende de lo que ya se llenó antes.
    // El mismo día, primero lo que entra: el dinero llega y después se guarda o se gasta.
    const entra = (r) => (r.mov.sentido === 'credito' ? 0 : 1);
    const porFecha = (a, b) => (a.mov.localDate < b.mov.localDate ? -1 : a.mov.localDate > b.mov.localDate ? 1 : entra(a) - entra(b) || (a.seq ?? 0) - (b.seq ?? 0));
    const nuevos = [...sinCaixinha, ...(await repo.bancoPorEstado('nuevo')).sort(porFecha)];
    const resumen = {};
    for (const reg of nuevos) {
      const hecho = await procesarUno(reg, cl, desde);
      await repo.guardarBanco(hecho);
      resumen[hecho.estado] = (resumen[hecho.estado] ?? 0) + 1;
    }
    const duplicados = await revisarImportadosContraManuales();
    if (duplicados) resumen.duplicadoManual = duplicados;
    return resumen;
  }

  /**
   * Revisión única de lo que ya entró al libro: si un importado coincide con
   * algo que apuntaste a mano, se pregunta. Cubre lo importado antes de que
   * existiera esta comprobación. Cada registro se revisa una sola vez.
   */
  async function revisarImportadosContraManuales() {
    const abierto = await comandos.periodoActual();
    let n = 0;
    for (const reg of await repo.bancoPorEstado('contabilizado')) {
      if (reg.revisadoManual || reg.decididoPor === 'usuario' || !reg.movementId) continue;
      const libro = (await repo.movimientos({ periodId: abierto.id })).find((m) => m.id === reg.movementId);
      if (!libro) {
        await repo.guardarBanco({ ...reg, revisadoManual: true });
        continue;
      }
      const cand = await candidatosManuales(reg.mov, { excluir: [reg.movementId, ...(reg.manualesDescartados ?? [])] });
      if (cand.length) {
        n += 1;
        await repo.guardarBanco(anotar(reg, 'conflicto', 'DUPLICADO_DE_MANUAL', { candidatos: cand.map((x) => x.id), candidatosInfo: cand, revisadoManual: true }));
      } else {
        await repo.guardarBanco({ ...reg, revisadoManual: true });
      }
    }
    return n;
  }

  // =======================================================================
  // Pendientes: lo que FINC te pregunta
  // =======================================================================

  async function pendientes() {
    const lista = [...(await repo.bancoPorEstado('pendiente')), ...(await repo.bancoPorEstado('conflicto'))];
    return lista.sort((a, b) => (a.mov.localDate < b.mov.localDate ? -1 : 1));
  }

  /** Crea una regla del usuario a partir de un movimiento («recordar»). */
  function reglaDesde(reg, entonces, por) {
    const mov = reg.mov;
    let cuando;
    let nombre;
    if (por === 'comercio' && (mov.comercio?.cnpj || mov.contraparte?.tipoDocumento === 'CNPJ')) {
      cuando = { op: 'comercioCnpjEn', args: [mov.comercio?.cnpj ?? mov.contraparte.documento] };
      nombre = mov.comercio?.nombre ?? mov.contraparte?.nombre ?? 'Comercio';
    } else if (por === 'contraparte' && mov.contraparte?.documento) {
      cuando = { op: 'and', args: [{ op: 'sentidoEs', args: [mov.sentido] }, { op: 'documentoContraparteEn', args: [mov.contraparte.documento] }] };
      nombre = mov.contraparte.nombre ?? 'Contraparte';
    } else {
      // Por descripción exacta normalizada: válido para compras con tarjeta sin datos del comercio.
      const texto = normalizarTexto(mov.descripcion).replace(/\d{2}\/\d{2}.*$/, '').trim();
      if (!texto) return null;
      cuando = { op: 'and', args: [{ op: 'sentidoEs', args: [mov.sentido] }, { op: 'descripcionContiene', args: [texto] }] };
      nombre = mov.descripcion;
    }
    return { id: `U-${reloj.ahora().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, nombre: nombre.slice(0, 60), prioridad: 500, activa: true, cuando, entonces, creadaEn: reloj.ahora() };
  }

  /**
   * Tu respuesta a un pendiente.
   *
   * @param {string} idExterno
   * @param {Object} d
   * @param {'gasto'|'ingreso'|'interno'|'liquidacion'|'descartar'|'enlazar'|'caixinha'} d.accion
   * @param {string} [d.bucket] [d.categoryId] [d.destinoId] [d.movementId]
   * @param {string[]} [d.buckets]  techos del ingreso
   * @param {'comercio'|'contraparte'|'descripcion'} [d.recordar]  crear una regla para los siguientes
   * @param {boolean} [d.confirmado] [d.aceptaForzado]  [d.justificacion]
   */
  async function resolver(idExterno, d) {
    const reg = await repo.bancoRegistro(idExterno);
    if (!reg || !['pendiente', 'conflicto'].includes(reg.estado)) return { ok: false, codigo: 'NO_PENDIENTE' };
    const mov = reg.mov;
    let hecho;

    if (d.accion === 'es-el-mismo') {
      // Es lo que apuntaste a mano: tu apunte se queda y el del banco se enlaza.
      if (!d.movementId || !(reg.candidatos ?? []).includes(d.movementId)) return { ok: false, codigo: 'SIN_CANDIDATO' };
      if (reg.estado === 'conflicto' && reg.movementId) {
        const r = await comandos.anularMovimiento(reg.movementId, { porEdicion: true });
        if (!r.ok) return r;
      }
      hecho = anotar({ ...reg, candidatosInfo: null }, 'conciliado', 'ES_EL_MANUAL', { movementId: d.movementId, decididoPor: 'usuario' });
    } else if (d.accion === 'son-distintos') {
      // No es lo manual: si ya estaba en el libro se queda; si no, se clasifica.
      const descartados = [...(reg.manualesDescartados ?? []), ...(reg.candidatos ?? [])];
      hecho = reg.estado === 'conflicto' && reg.movementId
        ? anotar({ ...reg, manualesDescartados: descartados, candidatosInfo: null }, 'contabilizado', 'DISTINTO_DEL_MANUAL', { revisadoManual: true })
        : anotar({ ...reg, manualesDescartados: descartados, ignorarManual: true, candidatosInfo: null }, 'nuevo', 'DISTINTO_DEL_MANUAL');
      await repo.guardarBanco(hecho);
      if (hecho.estado === 'nuevo') await procesar();
      await repo.agregarEvento({ tipo: 'BANCO_DECIDIDO', detalle: { accion: d.accion } });
      return { ok: true, registro: await repo.bancoRegistro(reg.idExterno), regla: null, aplicadaA: 0 };
    } else if (d.accion === 'mantener') {
      // Conflicto: tu versión en FINC se queda como está.
      hecho = anotar(reg, reg.movementId ? 'contabilizado' : 'descartado', 'MANTENIDO_POR_USUARIO', { decididoPor: 'usuario' });
    } else if (d.accion === 'usar-banco') {
      // Conflicto: aplicar lo que dice el banco.
      if (reg.motivo?.startsWith('ELIMINADO') && reg.movementId) {
        const r = await comandos.anularMovimiento(reg.movementId, { porEdicion: true });
        if (!r.ok) return r;
        hecho = anotar({ ...reg, movementId: null }, 'eliminado', 'ELIMINADO_POR_USUARIO', { decididoPor: 'usuario' });
      } else if (reg.movementId) {
        const r = await comandos.editarMovimiento(reg.movementId, { importeCents: mov.importeCents, confirmado: true });
        if (!r.ok) return r;
        const tras = await repo.bancoRegistro(reg.idExterno);
        hecho = anotar({ ...(tras ?? reg), movementId: r.movimiento.id, editadoManual: false }, 'contabilizado', 'BANCO_APLICADO_POR_USUARIO', { decididoPor: 'usuario' });
      } else {
        hecho = anotar(reg, 'nuevo', 'REPROCESAR');
      }
    } else if (d.accion === 'rescate') {
      // D17: «lo repondré» abre la deuda; «lo uso para…» suma ese dinero al
      // techo elegido (sale de tus ahorros, no es un ingreso de fuera).
      if (d.reponer) {
        const e = await estado();
        await repo.guardarEstadoBanco({ deudas: registrarRescate(e.deudas, mov) });
        hecho = anotar(reg, 'rescate', 'REPONER', { decididoPor: 'usuario' });
      } else if (ORIGENES_RESCATE.includes(d.origen)) {
        // D23: salió de esa Caixinha y lo gastaste. No hay nada que reponer y
        // no entra como ingreso: lo que pagaste con él ya llega del banco por
        // su lado (y Esenciales sigue al saldo real de la cuenta, D21).
        hecho = anotar(reg, 'rescate', 'RESCATE_GASTADO', { decididoPor: 'usuario', origen: d.origen });
      } else if (USOS_RESCATE.includes(d.uso)) {
        const u = await usarRescate(reg, d.uso, 'RESCATE_USADO', { decididoPor: 'usuario' });
        if (u.error) return { ok: false, ...u.error };
        hecho = u.hecho;
      } else {
        return { ok: false, codigo: 'USO_INVALIDO' };
      }
    } else if (d.accion === 'interno' || d.accion === 'liquidacion' || d.accion === 'descartar') {
      hecho = anotar(reg, d.accion === 'descartar' ? 'descartado' : d.accion, 'DECIDIDO_POR_USUARIO', { decididoPor: 'usuario' });
    } else if (d.accion === 'enlazar') {
      hecho = anotar(reg, 'conciliado', 'ENLAZADO_POR_USUARIO', { movementId: d.movementId, decididoPor: 'usuario' });
    } else if (d.accion === 'gasto' || d.accion === 'caixinha') {
      const donde = await ubicacion(mov);
      const importe = d.accion === 'caixinha' && reg.restoCents ? reg.restoCents : mov.importeCents;
      const antes = await comandos.periodoActual();
      const libre = Math.max(0, (antes.techos?.[d.bucket] ?? 0) - (antes.totales?.[d.bucket] ?? 0));
      const datos = d.destinoTexto
        ? { categoryId: d.categoryId ?? null, destinoId: d.destinoId ?? null, destinoTexto: d.destinoTexto }
        : await conDestino(d.bucket, { categoryId: d.categoryId ?? null, destinoId: d.destinoId ?? null }, mov);
      const r = await comandos.registrarGasto({
        importeCents: importe,
        bucket: d.bucket,
        ...datos,
        ts: donde.ts,
        localDate: donde.localDate,
        periodId: donde.periodId,
        nota: notaDe(mov, donde.nota),
        origen: 'nubank',
        externalRef: reg.idExterno,
        fechaReal: donde.fechaReal,
        confirmado: d.confirmado,
        aceptaForzado: d.aceptaForzado,
        justificacion: d.justificacion,
        razonReserva: d.razonReserva,
        tags: d.tags,
      });
      if (!r.ok) return { ok: false, ...r };
      if (d.accion === 'caixinha') await deEsenciales(r.movimiento.id, d.bucket, importe - libre);
      hecho = anotar(reg, 'contabilizado', 'DECIDIDO_POR_USUARIO', { movementId: r.movimiento.id, decididoPor: 'usuario' });
    } else if (d.accion === 'ingreso') {
      const donde = await ubicacion(mov);
      const r = await comandos.registrarIngreso({
        importeCents: mov.importeCents,
        categoryId: d.categoryId ?? 'otro-ingreso',
        buckets: d.buckets,
        ts: donde.ts,
        localDate: donde.localDate,
        periodId: donde.periodId,
        nota: notaDe(mov, donde.nota),
        origen: 'nubank',
        externalRef: reg.idExterno,
        fechaReal: donde.fechaReal,
      });
      if (!r.ok) return { ok: false, ...r };
      hecho = anotar(reg, 'contabilizado', 'DECIDIDO_POR_USUARIO', { movementId: r.movimiento.id, decididoPor: 'usuario' });
    } else {
      return { ok: false, codigo: 'ACCION_DESCONOCIDA' };
    }

    await repo.guardarBanco(hecho);

    // «Recordar»: una regla explícita para los siguientes. Nunca aprende sola.
    let regla = null;
    let aplicadaA = 0;
    if (d.recordar && ['gasto', 'ingreso', 'interno', 'liquidacion'].includes(d.accion)) {
      const entonces = d.accion === 'gasto'
        ? { accion: 'gasto', bucket: d.bucket, categoryId: d.categoryId ?? null, destinoId: d.destinoId ?? null }
        : d.accion === 'ingreso'
          ? { accion: 'ingreso', categoryId: d.categoryId ?? 'otro-ingreso' }
          : { accion: d.accion };
      regla = reglaDesde(reg, entonces, d.recordar);
      if (regla) {
        const e = await repo.estadoBanco();
        const config = e.config ?? configuracionPorDefecto();
        await repo.guardarEstadoBanco({ config: { ...config, reglas: [...(config.reglas ?? []), regla] } });
        // Los demás pendientes vuelven a pasar por el motor con la regla nueva.
        for (const otro of await repo.bancoPorEstado('pendiente')) {
          if (otro.motivo === 'POSIBLE_DUPLICADO') continue;
          await repo.guardarBanco({ ...otro, estado: 'nuevo' });
        }
        const r = await procesar();
        aplicadaA = (r.contabilizado ?? 0) + (r.interno ?? 0) + (r.liquidacion ?? 0);
      }
    }

    await repo.agregarEvento({ tipo: 'BANCO_DECIDIDO', detalle: { accion: d.accion, recordar: d.recordar ?? null } });
    await ajustarAlBanco();
    return { ok: true, registro: hecho, regla, aplicadaA };
  }

  // =======================================================================
  // Lectura para la interfaz
  // =======================================================================

  async function resumen() {
    const e = await estado();
    const pend = await pendientes();
    return {
      // Igual que pasarela.emparejada(): sin token o sin clave privada (tras
      // restaurar una copia o un 401) hay que volver a emparejar.
      emparejado: Boolean(e.pasarela?.url && e.pasarela?.token && (await repo.dispositivoBanco())?.privada),
      pasarelaUrl: e.pasarela?.url ?? null,
      conexion: e.conexion ?? null,
      ultimaSyncOk: e.ultimaSyncOk ?? null,
      ultimoError: e.ultimoError ?? null,
      pendientes: pend.length,
      reposicion: recordatorio(e.deudas, { formato: formatear }),
      deudaCents: totalPendiente(e.deudas),
      importarDesde: e.importarDesde ?? null,
      avisos: e.avisos ?? null,
      saldos: e.saldos ?? null,
      copiaReconstruccion: await hayCopiaReconstruccion(),
    };
  }

  // =======================================================================
  // Configuración desde Ajustes
  // =======================================================================

  async function guardarConfig(cambio) {
    const e = await repo.estadoBanco();
    const actual = e.config ?? configuracionPorDefecto();
    const siguiente = normalizarConfiguracion({ ...actual, ...cambio(actual) });
    await repo.guardarEstadoBanco({ config: siguiente });
    return siguiente;
  }

  const config = {
    leer: async () => (await estado()).config,

    /** Habilita una cuenta como propia (D9): banco + número, o banco + titular. */
    agregarCuenta: (cuenta) =>
      guardarConfig((c) => ({ propios: { ...c.propios, cuentas: [...(c.propios?.cuentas ?? []), cuenta] } })),

    quitarCuenta: (indice) =>
      guardarConfig((c) => ({ propios: { ...c.propios, cuentas: (c.propios?.cuentas ?? []).filter((_, i) => i !== indice) } })),

    /** Marca o desmarca un destino de FINC como «se guarda en Caixinha» (D4). */
    alternarCaixinha: (bucket, destinoId) =>
      guardarConfig((c) => {
        const lista = c.caixinha?.destinos ?? [];
        const esta = lista.some((d) => d.bucket === bucket && d.destinoId === destinoId);
        return { caixinha: { destinos: esta ? lista.filter((d) => !(d.bucket === bucket && d.destinoId === destinoId)) : [...lista, { bucket, destinoId }] } };
      }),

    /** D14: bancos desde los que llega el adelanto del sueldo (vacío = sin ciclo). */
    fijarAdelanto: (bancos) => guardarConfig(() => ({ adelanto: { bancos } })),

    agregarPagadorNomina: (documento) => guardarConfig((c) => ({ pagadoresNomina: [...(c.pagadoresNomina ?? []), documento] })),

    quitarRegla: (id) => guardarConfig((c) => ({ reglas: (c.reglas ?? []).filter((r) => r.id !== id) })),

    async fijarInicio(fecha) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha ?? '')) return { ok: false };
      await repo.guardarEstadoBanco({ importarDesde: fecha });
      return { ok: true };
    },
  };

  // =======================================================================
  // Reconstruir el mes con Nubank («el banco manda»)
  // =======================================================================

  const CLAVE_COPIA = 'copiaReconstruccion';
  const CONSERVAR_DECISION = ['interno', 'liquidacion', 'descartado'];

  /**
   * Rehace el mes abierto con lo que trae Nubank:
   *  1. guarda una copia completa dentro de la app (para deshacer);
   *  2. quita del mes lo apuntado a mano y lo importado (y, con el sueldo en
   *     partes, el ingreso fijo del día 1: el sueldo real llega del banco);
   *  3. si hubo adelanto desde Caixa al final del mes anterior (D14), el mes
   *     empieza ese día;
   *  4. vuelve a pasar todo lo del banco por las reglas: lo dudoso, a preguntas.
   * Las decisiones tuyas sin efecto en techos (entre mis cuentas, pago de
   * tarjeta, no contarlo) se conservan.
   */
  async function reconstruirMes() {
    const abierto = await comandos.periodoActual();
    const datos = await repo.exportar();
    datos.settings = (datos.settings ?? []).filter((r) => r.key !== CLAVE_COPIA);
    await repo.motor.guardar('settings', { key: CLAVE_COPIA, ts: reloj.ahora(), periodId: abierto.id, datos });

    const ajustes = await repo.ajustes();
    const conCiclo = Boolean(ajustes?.ciclo?.activo);
    const e = await estado();

    // ¿Empieza el mes con un adelanto de finales del anterior?
    let inicio = abierto.inicio ?? `${abierto.id}-01`;
    const bancos = e.config.adelanto?.bancos ?? [];
    if (conCiclo && bancos.length) {
      const anterior = anteriorPeriodo(abierto.id);
      const dia = ajustes.ciclo.diaAdelanto ?? DIA_ADELANTO_POR_DEFECTO;
      const fechas = (await repo.bancoTodos())
        .filter((r) => r.mov?.sentido === 'credito' && bancos.includes(soloDigitos(r.mov.contraparte?.banco)) && periodoDeFecha(r.mov.localDate) === anterior && diaDeFecha(r.mov.localDate) >= dia)
        .map((r) => r.mov.localDate)
        .sort();
      if (fechas.length) inicio = fechas[0];
    }

    // Quitar del mes lo manual, lo importado y (con ciclo) el ingreso fijo.
    let quitados = 0;
    for (const m of await repo.movimientos({ periodId: abierto.id })) {
      const origen = m.origen ?? 'manual';
      if (origen === 'manual' || origen === 'nubank' || (conCiclo && origen === 'ingreso-normal')) {
        const r = await comandos.anularMovimiento(m.id, { porEdicion: true });
        if (r.ok) quitados += 1;
      }
    }

    if (inicio < `${abierto.id}-01`) {
      const p = await repo.periodo(abierto.id);
      await repo.guardarPeriodo({ ...p, inicio });
    }

    // La bandeja desde el inicio vuelve a «nuevo».
    for (const r of await repo.bancoTodos()) {
      if (!r.mov || r.mov.localDate < inicio || r.estado === 'eliminado') continue;
      if (r.decididoPor === 'usuario' && CONSERVAR_DECISION.includes(r.estado)) continue;
      await repo.guardarBanco({
        ...r, estado: 'nuevo', movementId: null, motivo: 'RECONSTRUCCION', decididoPor: null, editadoManual: false,
        candidatos: null, candidatosInfo: null, ignorarManual: false, manualesDescartados: [], revisadoManual: false,
        veredicto: null, requiere: null, opciones: null, restoCents: null, reposicionCents: null, clasificacion: null, caixinha: null, uso: null,
      });
    }

    // Las reposiciones de Caixinha se rehacen desde el inicio.
    const deudas = (e.deudas ?? [])
      .filter((d) => d.fecha < inicio)
      .map((d) => {
        const abonos = d.abonos.filter((a) => a.fecha < inicio);
        return { ...d, abonos, pendienteCents: d.importeCents - abonos.reduce((t, a) => t + a.cents, 0) };
      });
    // Solo cuenta como hecha si había datos del banco con los que rehacer el mes:
    // una reconstrucción sin datos (p. ej. la pasarela aún no importaba) se repite.
    const conDatos = (await repo.bancoTodos()).length > 0;
    await repo.guardarEstadoBanco({ deudas, importarDesde: inicio, ...(conCiclo && conDatos ? { reconstruidoPeriodo: abierto.id, reconstruidoConDatos: true, reconstruccionVersion: VERSION_RECONSTRUCCION } : { reconstruidoPeriodo: null }) });

    const resumen = await procesar();
    await ajustarAlBanco();
    await repo.agregarEvento({ tipo: 'MES_RECONSTRUIDO', periodId: abierto.id, detalle: { quitados, inicio } });
    return { ok: true, quitados, inicio, resumen, pendientes: (await pendientes()).length };
  }

  /**
   * Automático (sin botones): con el iPhone emparejado, deja el sueldo en
   * partes configurado (D14) si nunca se configuró, y actualiza el día del
   * adelanto antiguo (25) al nuevo por defecto (20).
   */
  async function asegurarConfiguracion({ emparejado } = {}) {
    if (!emparejado) return { cambiado: false };
    const ajustes = await repo.ajustes();
    let cambiado = false;
    if (!ajustes?.ciclo) {
      await comandos.configurarCiclo({ activo: true });
      cambiado = true;
    } else if (ajustes.ciclo.diaAdelanto === 25) {
      await comandos.configurarCiclo({ ...ajustes.ciclo, diaAdelanto: DIA_ADELANTO_POR_DEFECTO });
      cambiado = true;
    }
    const tras = await repo.ajustes();
    const e = await estado();
    // D20: meses sin sueldo (no te pagan los 700): diciembre y enero.
    if (tras?.ciclo?.activo && !Array.isArray(tras.ciclo.mesesSinSueldo)) {
      await comandos.configurarCiclo({ ...tras.ciclo, mesesSinSueldo: ['12', '01'] });
      cambiado = true;
    }
    // D18: los rescates del mes en curso no cuentan; desde el siguiente, se declaran.
    if (!e.rescatesDesdePeriodo) {
      await repo.guardarEstadoBanco({ rescatesDesdePeriodo: siguientePeriodo((await comandos.periodoActual()).id) });
      cambiado = true;
    }
    if (!e.rescatesDesde && (await rescatesDesde())) cambiado = true;
    // D23: desde el 11/12 los rescates vuelven a declararse. Los que ya se
    // apuntaron solos en Esenciales desde esa fecha vuelven a Pendientes.
    const ahoraE = await repo.estadoBanco();
    if (ahoraE.rescatesDesdePeriodo && !ahoraE.rescatesD23) {
      const desdeAntes = (await repo.estadoBanco()).rescatesDesde;
      if (!desdeAntes || desdeAntes > RESCATES_SE_DECLARAN_DESDE) await repo.guardarEstadoBanco({ rescatesDesde: RESCATES_SE_DECLARAN_DESDE });
      for (const r of await repo.bancoPorEstado('contabilizado')) {
        if (r.motivo !== 'RESCATE_ESTE_MES_A_ESENCIALES' || r.mov.localDate < RESCATES_SE_DECLARAN_DESDE) continue;
        if (r.movementId) {
          const a = await comandos.anularMovimiento(r.movementId, { porEdicion: true });
          if (!a.ok) continue;
        }
        await repo.guardarBanco(anotar({ ...r, movementId: null, uso: null }, 'pendiente', 'DECLARAR_RESCATE', { opciones: opcionesRescate() }));
      }
      await repo.guardarEstadoBanco({ rescatesD23: true });
      cambiado = true;
    }
    if (tras?.ciclo?.activo && !(e.config.adelanto?.bancos ?? []).length) {
      await config.fijarAdelanto([ISPB_CAIXA]);
      cambiado = true;
    }
    return { cambiado };
  }

  /**
   * Automático: el mes abierto se rige por el banco (D14, «el banco manda»).
   * Se reconstruye una sola vez por mes; un mes que empezó con el adelanto ya
   * nace del banco y no se toca.
   */
  async function asegurarMesDesdeBanco() {
    const ajustes = await repo.ajustes();
    if (!ajustes?.ciclo?.activo) return null;
    const abierto = await comandos.periodoActual();
    const e = await repo.estadoBanco();
    // Hecha y con datos: no se repite. Sin datos en la bandeja, esperar.
    if (e.reconstruidoPeriodo === abierto.id && e.reconstruidoConDatos && (e.reconstruccionVersion ?? 1) >= VERSION_RECONSTRUCCION) return null;
    if (!(await repo.bancoTodos()).length) return null;
    return reconstruirMes();
  }

  /** Vuelve exactamente a como estaba todo antes de reconstruir. */
  async function deshacerReconstruccion() {
    const copia = await repo.motor.obtener('settings', CLAVE_COPIA);
    if (!copia?.datos) return { ok: false, codigo: 'SIN_COPIA' };
    await repo.vaciar();
    await repo.importar(copia.datos);
    // La copia es de antes de reconstruir: sin esto, la sincronización siguiente
    // lo volvería a reconstruir solo y el «deshacer» no serviría de nada.
    await repo.guardarEstadoBanco({ reconstruidoPeriodo: copia.periodId, reconstruidoConDatos: true, reconstruccionVersion: VERSION_RECONSTRUCCION, reconstruccionDeshecha: copia.periodId });
    return { ok: true };
  }

  async function hayCopiaReconstruccion() {
    const copia = await repo.motor.obtener('settings', CLAVE_COPIA);
    return copia ? { ts: copia.ts, periodId: copia.periodId } : null;
  }

  // Todo lo que escribe en la bandeja o en el libro va en fila: dos
  // sincronizaciones (o una sincronización y una respuesta tuya) nunca
  // procesan a la vez el mismo movimiento. Las llamadas internas no pasan
  // por la fila, así que no se bloquean entre sí.
  let cola = Promise.resolve();
  const enFila = (fn) => (...a) => {
    const r = cola.then(() => fn(...a));
    cola = r.catch(() => {});
    return r;
  };

  return {
    recibir: enFila(recibir),
    procesar: enFila(procesar),
    resolver: enFila(resolver),
    ajustarAlBanco: enFila(ajustarAlBanco),
    reconstruirMes: enFila(reconstruirMes),
    deshacerReconstruccion: enFila(deshacerReconstruccion),
    asegurarConfiguracion: enFila(asegurarConfiguracion),
    asegurarMesDesdeBanco: enFila(asegurarMesDesdeBanco),
    pendientes, resumen, estado, importarDesde, rescatesDesde, config, hayCopiaReconstruccion,
  };
}
