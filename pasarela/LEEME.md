# pasarela

Servidor mínimo de la integración con Nubank (Cloudflare Worker). Diseño en
[`docs/banco/DISEÑO.md`](../docs/banco/DISEÑO.md).

Hoy solo contiene la **sonda de la Fase 4**. El Worker llega en la Fase 5.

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

### 2. Ejecutar (en tu ordenador, Node 18 o superior)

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
