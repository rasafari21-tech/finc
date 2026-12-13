/**
 * Almacén de la pasarela sobre D1.
 *
 * Toda escritura que cambie movimientos va en un `batch`, que D1 ejecuta como
 * una transacción: o entran todos los cambios y el contador de seq avanza, o no
 * entra nada. Es lo que permite reanudar sin duplicar tras una interrupción.
 */

const CLAVE_DISPOSITIVO = 'dispositivo';
const CLAVE_CONEXION = 'conexion';
const CLAVE_CONFIG = 'configBanco';
const TROZO = 100;

export function crearAlmacen(db) {
  async function leer(clave) {
    const fila = await db.prepare('SELECT valor FROM estado WHERE clave = ?').bind(clave).first();
    return fila ? JSON.parse(fila.valor) : null;
  }

  function escribir(clave, valor) {
    return db
      .prepare('INSERT INTO estado (clave, valor) VALUES (?, ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor')
      .bind(clave, JSON.stringify(valor));
  }

  const almacen = {
    // --- dispositivo ------------------------------------------------------

    dispositivo: () => leer(CLAVE_DISPOSITIVO),

    /**
     * Empareja un dispositivo. Si había otro, sus movimientos estaban cifrados
     * para una clave que ya no vale: se borran y se reimporta todo.
     */
    async emparejar(registro) {
      await db.batch([
        db.prepare('DELETE FROM movimientos'),
        escribir(CLAVE_DISPOSITIVO, registro),
        db.prepare("DELETE FROM estado WHERE clave = ?").bind(CLAVE_CONEXION),
      ]);
    },

    /** Revocar: sin dispositivo, sin movimientos, sin estado de conexión. */
    async vaciar() {
      // Los códigos de emparejar ya usados se recuerdan: revocar no los reactiva.
      await db.batch([db.prepare('DELETE FROM movimientos'), db.prepare("DELETE FROM estado WHERE clave <> 'codigosUsados'")]);
    },

    // --- estado genérico (VAPID, suscripciones, seguimiento de avisos) -------

    leerEstado: (clave) => leer(clave),

    async escribirEstado(clave, valor) {
      await escribir(clave, valor).run();
    },

    // --- configuración bancaria (D12) --------------------------------------

    configBanco: () => leer(CLAVE_CONFIG),

    async guardarConfigBanco(config) {
      await escribir(CLAVE_CONFIG, config).run();
    },

    // --- conexión ---------------------------------------------------------

    async conexion() {
      return (await leer(CLAVE_CONEXION)) ?? {};
    },

    async guardarConexion(parcial) {
      const actual = await almacen.conexion();
      const siguiente = { ...actual, ...parcial };
      await escribir(CLAVE_CONEXION, siguiente).run();
      return siguiente;
    },

    // --- movimientos ------------------------------------------------------

    /** Lo que la pasarela necesita para decidir cambios, sin descifrar nada. */
    async indice() {
      const { results } = await db
        .prepare('SELECT id_externo, firma, cuenta_id, fecha_local, eliminado FROM movimientos')
        .all();
      return new Map(results.map((r) => [r.id_externo, r]));
    },

    async seqActual() {
      const r = await db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM movimientos').first();
      return r?.n ?? 0;
    },

    /**
     * Aplica cambios. Cada cambio recibe el siguiente seq, de modo que la PWA
     * lo verá al pedir `desde` su último cursor.
     *
     * El seq se calcula dentro de la propia sentencia (MAX + 1): D1 ejecuta
     * las escrituras una a una, así que dos ciclos a la vez (cron horario y
     * «Sincronizar ahora») nunca reciben el mismo número ni uno por debajo
     * de un cursor que la PWA ya pasó.
     *
     * @param {Array<{idExterno, firma, cuentaId, fechaLocal, eliminado, cuerpo}>} cambios
     */
    async aplicar(cambios, ahora = Date.now()) {
      for (let i = 0; i < cambios.length; i += TROZO) {
        const trozo = cambios.slice(i, i + TROZO);
        const sentencias = trozo.map((c) =>
          db
            .prepare(
              `INSERT INTO movimientos (id_externo, seq, firma, cuenta_id, fecha_local, eliminado, cuerpo, actualizado_en)
               VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM movimientos), ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id_externo) DO UPDATE SET
                 seq = excluded.seq, firma = excluded.firma, cuenta_id = excluded.cuenta_id,
                 fecha_local = excluded.fecha_local, eliminado = excluded.eliminado,
                 cuerpo = excluded.cuerpo, actualizado_en = excluded.actualizado_en`,
            )
            .bind(c.idExterno, c.firma, c.cuentaId, c.fechaLocal, c.eliminado ? 1 : 0, c.cuerpo ?? null, ahora),
        );
        await db.batch(sentencias);
      }
      return almacen.seqActual();
    },

    /** Página para la PWA: todo lo que cambió después de `desde`. */
    async desde(desde, limite) {
      const { results } = await db
        .prepare('SELECT seq, id_externo, eliminado, cuerpo FROM movimientos WHERE seq > ? ORDER BY seq LIMIT ?')
        .bind(desde, limite + 1)
        .all();
      const hayMas = results.length > limite;
      const filas = hayMas ? results.slice(0, limite) : results;
      return {
        movimientos: filas.map((r) => ({ seq: r.seq, idExterno: r.id_externo, eliminado: r.eliminado === 1, cuerpo: r.cuerpo })),
        cursor: filas.length ? filas[filas.length - 1].seq : desde,
        hayMas,
      };
    },

    async contar() {
      const r = await db.prepare('SELECT COUNT(*) AS n FROM movimientos WHERE eliminado = 0').first();
      return r?.n ?? 0;
    },

    // --- bitácora -----------------------------------------------------------

    /** Solo códigos y conteos. Se conservan las últimas 1.000 entradas. */
    async anotar(tipo, codigo = null, n = null, ahora = Date.now()) {
      await db.batch([
        db.prepare('INSERT INTO bitacora (ts, tipo, codigo, n) VALUES (?, ?, ?, ?)').bind(ahora, tipo, codigo, n),
        db.prepare('DELETE FROM bitacora WHERE seq <= (SELECT MAX(seq) FROM bitacora) - 1000'),
      ]);
    },

    async bitacora(limite = 20) {
      const { results } = await db.prepare('SELECT ts, tipo, codigo, n FROM bitacora ORDER BY seq DESC LIMIT ?').bind(limite).all();
      return results;
    },
  };

  return almacen;
}
