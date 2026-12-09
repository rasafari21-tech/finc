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

## Desplegar desde el móvil (GitHub Actions)

Todo con el plan gratuito de Cloudflare. Una sola vez:

1. **Cuenta en cloudflare.com.** Entra una vez en *Workers & Pages* para que
   Cloudflare te asigne tu subdominio `….workers.dev`.
2. **Token de API**: *My Profile → API Tokens → Create Token*, plantilla
   «Edit Cloudflare Workers», y añade el permiso **Account · D1 · Edit**.
3. **Id de cuenta**: aparece en *Workers & Pages*, a la derecha («Account ID»).
4. **Secretos del repositorio** (Settings → Secrets and variables → Actions):
   `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `PLUGGY_CLIENT_ID`,
   `PLUGGY_CLIENT_SECRET`, `PLUGGY_ITEM_ID` y `CODIGO_EMPAREJAR` (una frase
   larga, 24+ caracteres, que solo tú conoces: la pedirá FINC al emparejar).
5. El despliegue se lanza solo al unir a `main` cambios de la pasarela, y a
   mano con **Actions → desplegar-pasarela → Run workflow** (por ejemplo tras
   cambiar un secreto: GitHub no avisa cuando cambian). El resumen de la
   ejecución muestra la **dirección de tu pasarela**.

Después, en FINC: Ajustes → Nubank → dirección + código → **Emparejar**, y
**Activar avisos** (con FINC añadida a la pantalla de inicio).

El flujo (`.github/workflows/desplegar-pasarela.yml`) pasa las pruebas, crea
la base D1 si no existe, aplica `esquema.sql`, despliega y carga los secretos.
No imprime ningún secreto: el repositorio es público.

## Avisos push

El push llega vacío; el iPhone pregunta a la pasarela qué pasó (`/estado`,
con su token) y escribe el aviso. Claves VAPID: las genera la pasarela la
primera vez y las guarda en D1. Cuándo se avisa: `src/push.js`
(`decidirAvisos`): movimientos por clasificar, autorización caducada o a 30/7/1
días de caducar, más de un día sin sincronizar, resumen diario 07:00 (São Paulo)
y semanal los lunes.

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
