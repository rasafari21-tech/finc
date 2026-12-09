-- Base de datos D1 de la pasarela FINC.
--
-- Solo lo imprescindible para servir movimientos por cursor. Importes,
-- descripciones, nombres y documentos van en `cuerpo`, cifrado para la clave
-- pública del iPhone: quien lea esta base no puede leerlos.
--
-- En claro quedan id externo, cuenta y fecha local: los necesita la pasarela
-- para detectar movimientos que el banco dejó de devolver.
--
-- Aplicar:  npx wrangler d1 execute finc-banco --remote --file=esquema.sql

CREATE TABLE IF NOT EXISTS movimientos (
  id_externo     TEXT PRIMARY KEY,
  seq            INTEGER NOT NULL UNIQUE,
  firma          TEXT NOT NULL,
  cuenta_id      TEXT NOT NULL,
  fecha_local    TEXT NOT NULL,
  eliminado      INTEGER NOT NULL DEFAULT 0,
  cuerpo         TEXT,
  actualizado_en INTEGER NOT NULL
);

-- Estado clave-valor: dispositivo emparejado, conexión, contador de seq.
CREATE TABLE IF NOT EXISTS estado (
  clave TEXT PRIMARY KEY,
  valor TEXT NOT NULL
);

-- Bitácora técnica: códigos y conteos, nunca importes ni textos.
CREATE TABLE IF NOT EXISTS bitacora (
  seq    INTEGER PRIMARY KEY AUTOINCREMENT,
  ts     INTEGER NOT NULL,
  tipo   TEXT NOT NULL,
  codigo TEXT,
  n      INTEGER
);
