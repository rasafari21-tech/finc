# pasarela

Servidor mínimo de la integración con Nubank (Cloudflare Worker). Diseño en
[`docs/banco/DISEÑO.md`](../docs/banco/DISEÑO.md).

Recoge los movimientos de Nubank vía Meu Pluggy, los cifra para tu iPhone y
los sirve por cursor. **No clasifica ni contabiliza**: eso lo hace FINC en el
teléfono.

## Estructura

```
src/index.js               rutas del Worker y cron horario
src/sincronizar.js         ciclo: ¿cambió el refresco? → descargar → comparar → guardar
src/adaptadores/pluggy.js  único archivo que conoce Pluggy (v2/transactions)
src/proveedor.js           contrato neutro y utilidades
src/almacen.js             D1: movimientos por seq, estado, bitácora
src/cifrado.js             ECDH P-256 + AES-GCM para el dispositivo
src/acceso.js              emparejar, token, CORS
esquema.sql                tablas D1
test/                      node --test, con SQLite real (node:sqlite)
herramientas/sonda.js      sonda de la Fase 4
```

Reutiliza `fechaLocal` y `parsearCentavos` del dominio de FINC (`src/dominio/`):
no hay una segunda implementación de fechas ni importes.

## Rutas

| Ruta | Acceso |
|---|---|
| `POST /emparejar` `{codigo, clavePublica}` | Código de emparejar |
| `GET /estado` | Token |
| `GET /sync?desde=<seq>&limite=<n>` | Token |
| `POST /sincronizar` | Token |
| `POST /revocar` | Token |

## Desplegar (cuando la Fase 7 permita emparejar el iPhone)

Sin dispositivo emparejado la pasarela no guarda nada, así que desplegarla antes
no aporta. Pasos, todos con el plan gratuito de Cloudflare:

1. Cuenta en cloudflare.com.
2. `npx wrangler d1 create finc-banco` y pegar el `database_id` en `wrangler.toml`.
3. `npx wrangler d1 execute finc-banco --remote --file=esquema.sql`
4. Secretos: `npx wrangler secret put PLUGGY_CLIENT_ID` (y `PLUGGY_CLIENT_SECRET`,
   `PLUGGY_ITEM_ID`, `CODIGO_EMPAREJAR`: una frase aleatoria de 24+ caracteres
   que solo tú conoces).
5. `npx wrangler deploy`

Si no tienes ordenador, se hará con un flujo de GitHub Actions que lee esos
mismos secretos del repositorio.

## Fase 4: la sonda

Comprueba qué entrega de verdad Meu Pluggy antes de construir nada sobre ello.
Solo lee: no crea conexiones ni fuerza actualizaciones.

### 1. Preparación (una vez, en tu navegador)

1. En **meu.pluggy.ai**, crea la cuenta y conecta Nubank (Open Finance). La
   autorización se da dentro de Nubank: FINC nunca ve tu contraseña.
2. En el **dashboard de Pluggy** (dashboard.pluggy.ai), crea una aplicación y
   copia `CLIENT_ID` y `CLIENT_SECRET`.
3. Conecta tu Meu Pluggy a esa aplicación con el conector *MeuPluggy* y anota el
   **itemId** que te da. Guárdalo: no hay forma de listarlo después.

**No pegues el `CLIENT_SECRET` en el chat ni lo subas al repositorio.**

### 2a. Ejecutar sin ordenador (GitHub Actions)

1. En github.com, en el repositorio: **Settings → Secrets and variables →
   Actions → New repository secret**. Crea `PLUGGY_CLIENT_ID`,
   `PLUGGY_CLIENT_SECRET` y `PLUGGY_ITEM_ID`.
2. El flujo `.github/workflows/sonda.yml` se ejecuta al subir cambios a la rama
   de la integración que toquen la sonda o `docs/banco/.disparar-sonda`.
3. Como el repositorio es **público**, corre en *modo público*: sin conteos, solo
   forma, enumeraciones y fechas del item. El resultado se guarda solo en
   `docs/banco/forma-datos.json`.

### 2b. Ejecutar en tu ordenador (Node 18 o superior)

```
PLUGGY_CLIENT_ID=… PLUGGY_CLIENT_SECRET=… PLUGGY_ITEM_ID=… npm run sonda
```

En Windows (PowerShell):

```
$env:PLUGGY_CLIENT_ID="…"; $env:PLUGGY_CLIENT_SECRET="…"; $env:PLUGGY_ITEM_ID="…"; npm run sonda
```

Ejecútala **varias veces a lo largo de 2–3 días**. Si puedes, una justo después
de hacer un Pix pequeño y otra al día siguiente. Así se mide:

- cada cuánto refresca de verdad Meu Pluggy;
- si una compra conserva su id al pasar de pendiente a confirmada;
- si el banco reemite alguna transacción con id nuevo.

### 3. Qué produce

| Archivo | Contenido | ¿Va al repo? |
|---|---|---|
| `docs/banco/forma-datos.json` | Rutas de campo, tipos, enumeraciones y conteos. **Ni importes, ni descripciones, ni nombres, ni documentos.** | Sí, después de que lo revises |
| `pasarela/herramientas/.sonda-local/historial.json` | Huellas SHA-256 e ids opacos para comparar ejecuciones | No (ignorado por git) |

Con `forma-datos.json` se completa la tabla «prometido vs. real» del diseño y se
decide si la latencia cumple la decisión D2.
