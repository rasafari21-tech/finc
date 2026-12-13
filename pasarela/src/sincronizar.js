/**
 * Ciclo de sincronización (decisión D2).
 *
 * Cada hora:
 *   1. Lee solo el estado de la conexión (barato; no fuerza consulta al banco).
 *   2. Si `ultimoRefresco` no cambió desde la última importación, termina.
 *   3. Si cambió, descarga el histórico completo, compara firmas y guarda solo
 *      lo nuevo o lo modificado, cifrado para el dispositivo.
 *   4. Solo entonces marca ese refresco como importado.
 *
 * Si algo falla a mitad, el paso 4 no ocurre y la hora siguiente lo reintenta.
 * Como cada cambio se identifica por id externo y firma, reintentar no duplica.
 */

import { validarMovimiento, sha256Hex, jsonCanonico } from './proveedor.js';

/**
 * Un movimiento que estaba y ya no viene se marca como eliminado solo si cae
 * dentro de la ventana que el proveedor acaba de devolver para esa cuenta (los
 * antiguos simplemente salen del histórico) y solo si la descarga no parece
 * truncada: si una cuenta trae menos de la mitad que antes, no se borra nada.
 */
const UMBRAL_DESCARGA_SOSPECHOSA = 0.5;

/** La firma cubre todo el movimiento salvo la huella, que se deriva de él. */
export async function firmaDe(mov) {
  const { huella, ...resto } = mov;
  return sha256Hex(jsonCanonico(resto));
}

/**
 * @param {Object} deps
 * @param {ReturnType<import('./almacen.js').crearAlmacen>} deps.almacen
 * @param {import('./proveedor.js').Proveedor} deps.proveedor
 * @param {(texto: string, clave: CryptoKey, aad: string) => Promise<string>} deps.cifrar
 * @param {(jwk: Object) => Promise<CryptoKey>} deps.importarClave
 * @param {number} [deps.ahora]
 * @param {boolean} [deps.forzar] importar aunque el refresco no haya cambiado
 * @param {(config: Object) => {clasificar: Function}} [deps.clasificadorDe]
 *        D12: con la configuración que subió la PWA, cuenta cuántos de los
 *        nuevos necesitan tu decisión. Sin configuración, no cuenta.
 */
export async function ejecutarCiclo({ almacen, proveedor, cifrar, importarClave, ahora = Date.now(), forzar = false, clasificadorDe = null }) {
  const dispositivo = await almacen.dispositivo();
  if (!dispositivo) {
    // Sin dispositivo no hay a quién cifrar: no se guarda nada. Los datos siguen
    // en Pluggy y entrarán al emparejar.
    await almacen.anotar('CICLO', 'SIN_EMPAREJAR', null, ahora);
    return { resultado: 'SIN_EMPAREJAR' };
  }

  await almacen.guardarConexion({ ultimoIntento: ahora });

  let estado;
  try {
    estado = await proveedor.estadoConexion();
  } catch (e) {
    return fallo(almacen, e, ahora);
  }

  const conexion = await almacen.guardarConexion({
    estado: estado.estado,
    ultimoRefresco: estado.ultimoRefresco,
    proximoRefresco: estado.proximoRefresco,
    consentimientoCaduca: estado.consentimientoCaduca,
    errorCodigo: estado.errorCodigo,
  });

  if (estado.estado === 'REQUIERE_AUTORIZACION' || estado.estado === 'ERROR') {
    await almacen.anotar('CICLO', estado.estado, null, ahora);
    return { resultado: estado.estado, errorCodigo: estado.errorCodigo };
  }

  if (estado.estado === 'ACTUALIZANDO') {
    // Meu Pluggy está trayendo datos ahora mismo: mejor esperar a que acabe.
    await almacen.anotar('CICLO', 'ACTUALIZANDO', null, ahora);
    return { resultado: 'ACTUALIZANDO' };
  }

  if (!forzar && estado.ultimoRefresco && estado.ultimoRefresco === conexion.ultimoRefrescoImportado) {
    if (!conexion.saldos) await guardarSaldos({ almacen, proveedor, cifrar, importarClave, dispositivo, ahora });
    return { resultado: 'SIN_CAMBIOS' };
  }

  let movimientos;
  try {
    movimientos = await proveedor.movimientos();
  } catch (e) {
    return fallo(almacen, e, ahora);
  }

  const clave = await importarClave(dispositivo.clavePublica);
  const indice = await almacen.indice();
  const config = clasificadorDe ? await almacen.configBanco() : null;
  const clasificador = config ? clasificadorDe(config) : null;
  let porDecidir = 0;
  const cambios = [];
  const vistos = new Set();
  let invalidos = 0;
  let nuevos = 0;
  let actualizados = 0;

  for (const mov of movimientos) {
    if (validarMovimiento(mov).length) {
      invalidos += 1;
      continue;
    }
    if (vistos.has(mov.idExterno)) continue; // el proveedor lo repitió en dos páginas
    vistos.add(mov.idExterno);

    const firma = await firmaDe(mov);
    const previo = indice.get(mov.idExterno);
    if (previo && previo.firma === firma && previo.eliminado === 0) continue;

    if (previo) actualizados += 1;
    else {
      nuevos += 1;
      // Lo anterior al inicio de la importación no se pregunta (D13).
      const desde = config?.importarDesde ?? null;
      if (clasificador && (!desde || mov.localDate >= desde)) {
        const accion = clasificador.clasificar(mov).accion;
        // Los aportes a Caixinha ya no se preguntan: el iPhone deduce a cuál
        // fueron con tus metas (elegirCaixinha). Solo cuenta lo que no tiene regla.
        // Los rescates se declaran (D17) desde la fecha que diga la app (D18).
        const rescateADeclarar = accion === 'rescate' && config?.rescatesDesde && mov.localDate >= config.rescatesDesde;
        // D21: las salidas sin regla entran solas en Esenciales; no se preguntan.
        const salidaSinRegla = config.salidasSinReglaAEsenciales !== false && accion === 'pendiente' && mov.sentido === 'debito' && clasificador.clasificar(mov).motivo === 'SIN_REGLA';
        if ((accion === 'pendiente' && !salidaSinRegla) || rescateADeclarar) porDecidir += 1;
      }
    }
    cambios.push({
      idExterno: mov.idExterno,
      firma,
      cuentaId: mov.cuentaId,
      fechaLocal: mov.localDate,
      eliminado: false,
      cuerpo: await cifrar(JSON.stringify(mov), clave, mov.idExterno),
    });
  }

  // --- desaparecidos -------------------------------------------------------
  const porCuenta = new Map();
  for (const mov of movimientos) {
    if (!vistos.has(mov.idExterno)) continue;
    const c = porCuenta.get(mov.cuentaId) ?? { n: 0, desde: mov.localDate };
    c.n += 1;
    if (mov.localDate < c.desde) c.desde = mov.localDate;
    porCuenta.set(mov.cuentaId, c);
  }

  let eliminados = 0;
  let descargaSospechosa = false;
  for (const [cuentaId, actual] of porCuenta) {
    const previos = [...indice.values()].filter((r) => r.cuenta_id === cuentaId && r.eliminado === 0 && r.fecha_local >= actual.desde);
    const ausentes = previos.filter((r) => !vistos.has(r.id_externo));
    if (!ausentes.length) continue;
    if (actual.n < previos.length * UMBRAL_DESCARGA_SOSPECHOSA) {
      descargaSospechosa = true;
      continue;
    }
    for (const r of ausentes) {
      eliminados += 1;
      cambios.push({
        idExterno: r.id_externo,
        firma: `eliminado:${r.firma}`,
        cuentaId,
        fechaLocal: r.fecha_local,
        eliminado: true,
        cuerpo: null,
      });
    }
  }

  // Si mientras se descargaba se emparejó otro iPhone, todo lo de arriba
  // está cifrado para una clave que ya no vale: no se guarda nada (el ciclo
  // siguiente lo descarga de nuevo para la clave nueva).
  const actual = await almacen.dispositivo();
  if (!actual || JSON.stringify(actual.clavePublica) !== JSON.stringify(dispositivo.clavePublica)) {
    await almacen.anotar('CICLO', 'DISPOSITIVO_CAMBIADO', null, ahora);
    return { resultado: 'DISPOSITIVO_CAMBIADO' };
  }

  const seq = await almacen.aplicar(cambios, ahora);

  await almacen.guardarConexion({
    ultimoRefrescoImportado: estado.ultimoRefresco,
    ultimaSyncOk: ahora,
    errorCodigo: null,
    errorDetalle: null,
    ultimaImportacion: { ts: ahora, nuevos, porDecidir: clasificador ? porDecidir : null, avisado: false },
  });
  await guardarSaldos({ almacen, proveedor, cifrar, importarClave, dispositivo, ahora });
  await almacen.anotar('IMPORTACION', descargaSospechosa ? 'DESCARGA_SOSPECHOSA' : 'OK', cambios.length, ahora);
  if (invalidos) await almacen.anotar('INVALIDOS', 'CONTRATO', invalidos, ahora);

  return { resultado: 'IMPORTADO', nuevos, actualizados, eliminados, invalidos, descargaSospechosa, seq, porDecidir: clasificador ? porDecidir : null };
}

/**
 * Saldos reales (cuenta, tarjeta, Caixinhas), cifrados para el iPhone como
 * los movimientos: la pasarela no guarda cifras en claro. Si falla, no
 * estropea la importación.
 */
async function guardarSaldos({ almacen, proveedor, cifrar, importarClave, dispositivo, ahora }) {
  if (typeof proveedor.saldos !== 'function') return;
  try {
    const saldos = await proveedor.saldos();
    const clave = await importarClave(dispositivo.clavePublica);
    await almacen.guardarConexion({ saldos: { cuerpo: await cifrar(JSON.stringify(saldos), clave, 'saldos'), ts: ahora } });
  } catch {
    await almacen.anotar('SALDOS', 'FALLO', null, ahora);
  }
}

async function fallo(almacen, e, ahora) {
  const codigo = e?.codigo ?? 'DESCONOCIDO';
  // El detalle es el código del proveedor (p. ej. CLIENT_SECRET_EXPIRED): no
  // contiene ningún secreto y dice exactamente qué falla.
  const detalle = typeof e?.detalle === 'string' ? e.detalle.slice(0, 60) : null;
  await almacen.guardarConexion({ errorCodigo: codigo, errorDetalle: detalle, ultimoFallo: ahora });
  await almacen.anotar('FALLO', codigo, null, ahora);
  return { resultado: 'FALLO', errorCodigo: codigo };
}
