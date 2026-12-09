/**
 * D1 de mentira sobre SQLite real (node:sqlite).
 *
 * Imita la parte de la API de D1 que usa la pasarela —prepare/bind/first/all/
 * run y batch transaccional— para que los tests ejecuten el SQL de verdad en
 * vez de un simulacro en memoria.
 */

import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const ESQUEMA = new URL('../../esquema.sql', import.meta.url);

export function crearD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(ESQUEMA, 'utf8'));

  const normalizar = (args) => args.map((a) => (a === undefined ? null : typeof a === 'boolean' ? Number(a) : a));
  const plano = (fila) => (fila ? { ...fila } : null);

  function prepare(sql, args = []) {
    return {
      sql,
      args,
      bind: (...nuevos) => prepare(sql, normalizar(nuevos)),
      first: async (col) => {
        const f = plano(db.prepare(sql).get(...args));
        return f && col ? f[col] : f;
      },
      all: async () => ({ results: db.prepare(sql).all(...args).map(plano) }),
      run: async () => {
        const r = db.prepare(sql).run(...args);
        return { success: true, meta: { changes: Number(r.changes) } };
      },
    };
  }

  return {
    prepare: (sql) => prepare(sql),
    async batch(sentencias) {
      db.exec('BEGIN');
      try {
        const salida = [];
        for (const s of sentencias) salida.push(db.prepare(s.sql).run(...s.args));
        db.exec('COMMIT');
        return salida;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    /** Solo tests: acceso directo. */
    crudo: db,
  };
}
