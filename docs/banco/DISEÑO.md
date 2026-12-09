# Diseño: importación bancaria en FINC

Estado: **Fase 3, pendiente de aprobación.** Las decisiones de producto están en
[`DECISIONES.md`](./DECISIONES.md). Todo lo marcado *«a confirmar en Fase 4»*
procede de documentación leída de forma indirecta y no se implementa hasta
verlo en datos reales.

---

## 1. Principio rector

La automatización se adapta a FINC, no al revés:

- Un movimiento importado entra al libro **por la misma puerta** que uno manual:
  `comandos.registrarGasto` / `comandos.registrarIngreso` (`src/app/comandos.js`).
  No hay un segundo cálculo de totales ni un segundo motor de reglas.
- Las 18 reglas núcleo (`src/dominio/reglas.js`) **también juzgan** lo importado.
- El servidor no sabe qué es un techo. Clasificar y contabilizar ocurre en el
  iPhone, con el dominio que ya existe.
- Los movimientos manuales siguen siendo 100 % locales, como hoy.

```
Nubank ─Open Finance→ Meu Pluggy ─API→ pasarela/ (Cloudflare Worker)            iPhone (PWA)
                                       ├ adaptadores/pluggy.js  ← único código   GET /sync?desde=seq
                                       │   que conoce a Pluggy   ──────────────→ almacén `banco` (bandeja)
                                       ├ normaliza → MovimientoBancario            → dominio/banco: reglas
                                       ├ D1: id externo único, seq, versión        → reglas núcleo R-xx
                                       ├ cron horario: ¿cambió lastUpdatedAt?      → comandos.registrar*
                                       └ Web Push sin cifras
```

---

## 2. Contrato neutro `MovimientoBancario`

Lo emite el adaptador del proveedor. Es la frontera: cambiar de proveedor es
escribir otro adaptador que produzca esto. Lo que el proveedor no dé con
certeza queda en `null`; nunca se rellena por inferencia.

| Campo | Tipo | Notas |
|---|---|---|
| `idExterno` | string | `'<proveedor>:<id>'`, p. ej. `pluggy:3f2a…`. Clave de idempotencia. |
| `proveedor` | string | `'pluggy'` |
| `cuentaId` | string | id de la cuenta en el proveedor |
| `tipoCuenta` | `'corriente'｜'tarjeta'` | |
| `sentido` | `'debito'｜'credito'` | Del campo de tipo del proveedor, **no del signo** del importe. |
| `importeCents` | entero ≥ 0 | Valor absoluto vía `parsearCentavos` de `src/dominio/dinero.js`. |
| `fechaISO` | string | Tal como llega. |
| `localDate` | `YYYY-MM-DD` | `fechaLocal(ts, 'America/Sao_Paulo')` de `src/dominio/periodo.js`. |
| `estado` | `'pendiente'｜'confirmado'` | |
| `descripcion` | string | Texto del banco. |
| `metodo` | `'pix'｜'ted'｜'tarjeta'｜'boleto'｜'inversion'｜'otro'｜null` | `inversion` = aporte o rescate de Caixinha/RDB. |
| `operacion` | string｜null | `operationType` del proveedor tal cual (p. ej. `PIX`, `CARTAO`, `RESGATE_APLIC_FINANCEIRA`). Ojo: Pluggy usa `RESGATE_…` también para los **aportes**. |
| `contraparte` | `{nombre, documento, tipoDocumento, banco, agencia, cuenta}｜null` | La otra parte: el receptor en un débito, el pagador en un crédito. Pluggy no envía clave Pix. |
| `titular` | `{documento, banco, agencia, cuenta}｜null` | Tu lado del movimiento. Con `contraparte` permite reconocer transferencias entre cuentas propias. |
| `comercio` | `{nombre, cnpj, cnae, categoria}｜null` | Del `merchant` de Pluggy. |
| `tarjeta` | `{facturaId, cuota, totalCuotas, fechaCompra}｜null` | Solo en cuentas de tarjeta. |
| `categoriaProveedor` | string｜null | Solo informativo; **nunca** decide el techo. |
| `huella` | string | SHA-256 de `cuentaId · importeCents · localDate · descripción normalizada`. |
| `firma` | string | SHA-256 del movimiento normalizado. La pasarela la usa para saber si cambió; si cambia, el movimiento recibe un `seq` nuevo. |
| `eliminado` | boolean | El proveedor dejó de devolverlo. |

---

## 3. Pasarela (servidor)

### 3.1 Tablas D1

Definidas en [`pasarela/esquema.sql`](../../pasarela/esquema.sql):

| Tabla | Contenido |
|---|---|
| `movimientos` | `id_externo` (PK), `seq` (único, cursor), `firma`, `cuenta_id`, `fecha_local`, `eliminado`, `cuerpo` (**cifrado**), `actualizado_en` |
| `estado` | Clave-valor: dispositivo emparejado (hash del token + clave pública), conexión, contador de `seq` |
| `bitacora` | `ts`, `tipo`, `codigo`, `n`: solo códigos y conteos; se conservan las últimas 1.000 |

En claro quedan solo `id_externo`, `cuenta_id` y `fecha_local`, que la pasarela
necesita para detectar movimientos que el banco dejó de devolver. Importes,
descripciones, nombres y documentos van dentro de `cuerpo`.

Cada cambio (nuevo, modificado o eliminado) recibe el siguiente `seq` en un
`batch` transaccional junto con el contador: recibir el mismo movimiento N
veces no cambia nada, porque si la `firma` coincide no se escribe.

**Descarga completa por refresco.** La v2 de Pluggy no filtra por fecha de
actualización, así que en cada refresco nuevo (una vez al día) se descarga el
histórico entero (~6 meses) y se compara por firma. Un movimiento ausente se
marca `eliminado` solo si cae dentro de la ventana devuelta y la descarga no es
sospechosamente corta (menos de la mitad que antes).

### 3.2 Rutas

| Ruta | Qué hace |
|---|---|
| `GET /sync?desde=<seq>` | Filas con `seq > desde`, en orden, por páginas. |
| `GET /estado` | Estado de la conexión, última sync correcta, caducidad del consentimiento, último error. |
| `POST /webhook/<token>` | *Opcional, fuera del alcance inicial.* Si algún día se activa: deduplica por id de evento y solo dispara una sincronización. |
| `POST /emparejar` | Registra la clave pública del dispositivo y devuelve el token de acceso. Solo con código de un solo uso. |
| `POST /sincronizar` | Importa ahora aunque el refresco no haya cambiado (relee Pluggy; no fuerza consulta al banco). |
| `POST /revocar` | Vacía D1 y desempareja. |
| `POST /push/suscribir` | Guarda la suscripción Web Push. |
| cron (cada hora) | Con una apiKey vigente (se renueva antes de sus ~2 h), lee solo el item (`lastUpdatedAt`, `status`). **Si cambió respecto a la última importación**, importa las transacciones creadas o modificadas desde entonces. Si no cambió, no hace nada más. Comprueba también el estado y la caducidad del consentimiento. A las 07:00 America/Sao_Paulo (`0 10 * * *` UTC; Brasil no tiene horario de verano) envía el `RESUMEN_DIARIO`. |

### 3.3 Seguridad

- Secretos (`PLUGGY_CLIENT_ID`, `PLUGGY_CLIENT_SECRET`, claves VAPID) con
  `wrangler secret`, nunca en el repo.
- Token de dispositivo de 256 bits; en D1 solo su hash.
- CORS restringido al origen de la PWA. Todo por HTTPS.
- **Cifrado en reposo para el dispositivo:** el cuerpo de cada movimiento se cifra
  con ECDH P-256 + AES-GCM contra la clave pública del iPhone. La clave privada
  se genera en el teléfono como no exportable y no sale de él. Si alguien lee D1,
  ve texto cifrado.
- La bitácora guarda códigos de error y conteos; nunca importes, descripciones ni
  documentos.

**Límite honesto:** Pluggy y Nubank procesan y guardan estos datos en sus
servidores. FINC no puede impedirlo; sí garantiza que no se envían a ningún
servicio de IA, que no se guarda ninguna contraseña bancaria (el consentimiento
se da en Nubank) y que la conexión se puede revocar.

---

## 4. Lado del iPhone

### 4.1 Esquema v3 (migración aditiva)

Bloque `if (desde < 3)` en `src/datos/motor-idb.js`, igual que el de v2.

- Almacén nuevo **`banco`** (la bandeja): keyPath `idExterno`; índices `estado`,
  `movementId`. Guarda el `MovimientoBancario` del proveedor **separado** del
  movimiento de FINC.
- Estados de la bandeja: `nuevo → contabilizado | interno | liquidacion |
  conciliado | pendiente | descartado | conflicto`.
- Campos nuevos en `movements` (sin índice): `origen: 'nubank'`, `externalRef`,
  `fechaReal`, `editadoManual`.
- Ajustes nuevos: `banco {pasarelaUrl, cursor, ultimaSyncOk, estadoConexion}`,
  `cuentasPropias`, `reglasBanco`, `pagadoresNomina`.

### 4.2 Motor de reglas bancarias

Código en `src/dominio/banco/` (puro, sin I/O): `propios.js` (configuración y
validación), `reglas-banco.js` (reglas como datos) y `clasificar.js`. Reutiliza el
evaluador de `src/dominio/predicados.js`, ampliado con operadores bancarios
(`descripcionContiene`, `sentidoEs`, `metodoEs`, `tipoCuentaEs`, `operacionEs`,
`categoriaProveedorEn`, `documentoContraparteEn`, `cuentaContraparteEn`,
`bancoContraparteEn`, `comercioCnpjEn`, `importeEntre`, `mismaPersona`).
Primera coincidencia gana:

| Regla | Prioridad | Condición | Resultado |
|---|---|---|---|
| B-101 | 101 | inversión + crédito + «resgate» | `rescate`: ni ingreso ni gasto; abre una reposición (D11) |
| B-110 | 110 | la otra cuenta es una de tus **cuentas habilitadas** (banco + número, o banco + titular) | `interno` (D9) |
| B-201 | 201 | inversión + débito + «aplicação» | `aporte`: salda reposiciones y el resto va a tus destinos en Caixinha (D4) |
| B-210 | 210 | débito en cuenta + «pagamento de fatura»… | `liquidacion` |
| B-211 | 211 | débito «Credit card payment» a tu banco (ISPB Nubank) | `liquidacion` |
| B-212 | 212 | crédito en la cuenta de tarjeta + «pagamento» | `liquidacion` |
| B-215 | 215 | débito «Credit card payment» a otro banco | `pendiente` |
| B-220 | 220 | crédito de un pagador marcado como nómina | `nomina` (D5) |
| *tuyas* | 300–599 | lo que definas | `gasto` / `ingreso` / … con categorías y destinos existentes |
| CNAE:* | 600–649 | débito con CNAE del comercio en la tabla oficial (`cnae.js`) | `gasto` en la categoría del CNAE (D10) |
| TEXTO:* | 650–699 | débito cuya descripción nombra el tipo de negocio, sin exclusiones | `gasto` en esa categoría (D10) |
| B-701 | 701 | crédito + «estorno», «reembolso», «devolução» | `reembolso` → ingreso informal (D7) |
| B-710 | 710 | crédito «Cashback» | `ingreso` informal |
| B-801 | 801 | Pix recibido (de cualquier cuenta no habilitada, aunque tenga tu CPF) | `ingreso` informal (D5, D9) |
| — | — | nada coincide | `pendiente`: **nunca** una categoría por defecto |

Las reglas del usuario se validan (techo, categoría del catálogo, destino de
ajustes, operadores conocidos); una inválida no se aplica y se informa. Su
prioridad siempre cae en 300–599: van por delante del CNAE y del texto, pero no
pueden saltarse los internos ni las operaciones conocidas.

**Caixinha** (`reposiciones.js`): cada rescate abre una deuda; cada aporte salda
primero las deudas abiertas (sin gastar techo otra vez) y el resto se enlaza con
lo apuntado en FINC o queda pendiente con tus destinos en Caixinha como opciones. No se usa `historialComercio`: sería aprendizaje.

**Límite:** Pluggy no envía la clave Pix de la otra parte. Las claves Pix se
pueden guardar en la configuración, pero hoy las cuentas propias se reconocen
por documento y por banco + cuenta.

**Con los datos reales (365 movimientos, sin configuración):** 136 ingresos, 48
aportes y 34 rescates de Caixinha, **29 gastos clasificados solos** (23 de
supermercado, 5 de restaurante y 1 de transporte), 3 reembolsos, 1 liquidación y
114 pendientes: 51 Pix a personas, 33 pagos vía intermediarios de pago y 30
compras con tarjeta en unos 10 comercios. Esos se resuelven con reglas que el
usuario crea una vez por comercio o persona.

### 4.3 De la bandeja al libro

```
sincronizarBanco():  GET /sync → descifrar → guardar en `banco` (idempotente por idExterno)
                     → avanzar cursor SOLO tras la transacción local → procesarBandeja()

procesarBandeja(), por registro:
  conciliación (§5)  → si no es `nuevo`, aplicar transición y seguir
  clasificar         → interno | liquidacion           → marcar; no toca el libro
                     → gasto                            → registrarGasto(sin aceptaForzado ni confirmado)
                                                           ok:false → `pendiente` con el veredicto (D3)
                     → ingreso | reembolso              → registrarIngreso(selección por defecto) (D5, D7)
                     → nomina                           → enlazar con el ingreso-normal del mes
                                                           importe distinto → `pendiente`
                     → pendiente                        → `pendiente`
  mes cerrado (D8)   → se registra en el mes abierto con `fechaReal` y nota «Corresponde al dd/mm»
```

Orden en el arranque: `sincronizarBanco()` (si falla, no bloquea) →
`asegurarPeriodos()` → render. Así, lo que llegue a tiempo cae en su mes antes
del cierre perezoso.

**Destinos.** En los techos con destinos (Inversión, Recompensas), un gasto
importado con categoría pero sin destino va al destino «Otro» de ese techo con
«Categoría: comercio» como texto: es la convención de FINC, que no se cambia.
Reserva tiene destino único y lo pone `registrarGasto`.

Código: `src/app/banco.js` (`recibir`, `procesar`, `pendientes`, `resolver`,
`resumen`). «Recordar» al resolver crea una regla explícita (por CNPJ del
comercio, documento de la otra parte o descripción) y reprocesa los pendientes.

### 4.4 Edición manual

- `editarMovimiento` y `anularMovimiento` conservan `externalRef`, marcan
  `editadoManual` y actualizan `movementId` en la bandeja.
- Anulado por el usuario → bandeja en `descartado`: nunca se reimporta.
- Si el proveedor cambia un movimiento `editadoManual`, se guarda su versión en la
  bandeja y se abre un `conflicto` (almacén `conflicts`, ya existente). El libro no
  se toca.

---

## 5. Conciliación y duplicados

Por cada versión entrante:

| Situación | Resultado |
|---|---|
| `idExterno` desconocido y huella sin coincidencias | `nuevo` |
| Mismo `idExterno`, misma `version` | `sinCambios` |
| Mismo `idExterno`, cambia solo `estado` o `facturaId` | `actualizarEstado` (el libro no cambia) |
| Mismo `idExterno`, cambia el importe, sin edición manual, mes abierto | Se rehace vía `editarMovimiento` |
| Mismo `idExterno`, movimiento con `editadoManual` | `conflicto` |
| `eliminado` antes de contabilizar o en mes abierto | `cancelado` → `anularMovimiento` |
| `eliminado` en mes cerrado | `pendiente` |
| `idExterno` nuevo pero huella igual a otro reciente (el banco lo reemitió con id nuevo) | `posibleDuplicado` → `conflicts` + Pendientes. **Nunca se fusiona solo.** |
| Huella parecida a un movimiento **manual** del periodo (mismo importe, fecha ±2 días, sin `externalRef`) | Pendientes: «¿es el que apuntaste a mano?» → vincular con un toque |

---

## 6. Tarjeta de crédito

| Estado | Efecto en FINC |
|---|---|
| Compra pendiente (factura abierta) | **Cuenta como gasto al verla**, una sola vez |
| Compra confirmada (`PENDING → POSTED`, recibe `facturaId`) | Solo cambia el estado en la bandeja |
| Contabilizada | Tiene `movementId` en el libro |
| Factura | Se guarda para enlazar; no es un gasto |
| Pago de factura | `liquidacion`: nunca un segundo gasto; se enlaza a la factura si hay `facturaId` |
| Cuota *n/m* | Cada cuota en el mes de su factura (D6) |
| Reembolso / estorno | Ingreso informal (D7) |
| Cancelación (desaparece) | Ver §5 |

*A confirmar en Fase 4:* que `PENDING → POSTED` conserva el id, si las cuotas
futuras llegan por adelantado y el signo de los importes en cuentas de tarjeta.

---

## 7. Avisos

Web Push **sin carga**: el push no lleva datos. El Service Worker del iPhone,
al recibirlo, lee el token de IndexedDB, pide `/estado` a la pasarela y
escribe el aviso con `ultimoAviso`. Ningún dato pasa por el servicio de push
de Apple. VAPID (ES256, WebCrypto) generado y guardado por la pasarela en D1.

| Aviso | Cuándo | Texto (ejemplo) |
|---|---|---|
| `POR_CLASIFICAR` | Al importar, si hay movimientos que necesitan tu decisión (D12) | «5 movimientos nuevos · 3 necesitan tu clasificación» → abre FINC preguntando |
| `REAUTORIZAR` | Autorización caducada (como mucho uno al día) | «La autorización caducó…» |
| `CADUCA_30/7/1` | A 30, 7 y 1 día de caducar (una vez cada uno) | «Caduca en 7 días…» |
| `FALLA` | Más de 26 h sin sincronizar con error | «Hace más de un día que no llegan datos» |
| `RESUMEN_DIARIO` | 07:00 São Paulo, si hubo movimientos | «Ayer: 8 movimientos, 2 por clasificar» |
| `RESUMEN_SEMANAL` | Lunes 07:00 | «Tu semana con Nubank: 40 movimientos…» |

Requiere iOS 16.4+ y FINC añadida a la pantalla de inicio. Con FINC abierta,
además, el aviso del panel y la hoja «Pendiente» se abren solos.

## 8. Modelo de amenazas (resumen)

| Amenaza | Mitigación |
|---|---|
| Robo del secreto de Pluggy | Solo en secretos del Worker; nunca en el teléfono ni en el repo |
| Llamadas ajenas a la pasarela | Token de dispositivo y CORS |
| Webhook falsificado | No hay webhook en el alcance inicial; si se activa, solo dispararía una sincronización |
| Lectura de D1 | Cuerpos cifrados para la clave del dispositivo |
| Fugas en logs | Bitácora sin importes ni textos |
| Teléfono desbloqueado ajeno | Igual que hoy (datos en claro por decisión previa; `boveda.js` disponible) |

---

## 9. Prometido vs. real (Fase 4, primera ejecución: 2026-12-09)

Medido con la sonda sobre la conexión real (item creado ese mismo día). Forma
anonimizada en [`forma-datos.json`](./forma-datos.json).

| Punto | Documentación | Real |
|---|---|---|
| Endpoint de transacciones | `GET /transactions` paginado | **`/transactions` responde 410 `ENDPOINT_DEPRECATED`.** Hay que usar **`GET /v2/transactions?accountId=`** con cursor `next`; no acepta `pageSize`. |
| Autenticación | `POST /auth` → apiKey 2 h | ✅ Igual. Los secretos nuevos tienen formato `pluggy_sk_…` (56 caracteres). |
| `GET /items` (listar) | No disponible en Meu Pluggy | ✅ Confirmado (405). Hay que guardar el `itemId`. |
| Hora del refresco de Meu Pluggy | Cada 24 h | El item trae `lastUpdatedAt` y **`nextAutoSyncAt` = +24 h** desde la creación de la conexión (≈ 14:35 hora de Brasil). Confirma D2: se mira cada hora y se importa al cambiar. |
| Caducidad del consentimiento | 1 año | ✅ `consentExpiresAt` presente, a 1 año. Sirve para el aviso `REAUTORIZAR`. |
| Cuenta corriente | — | ✅ Llega: ~6 meses de histórico (desde 2026-06), todo `POSTED`. |
| Signo del importe | — | Cuenta corriente: `DEBIT` siempre negativo, `CREDIT` siempre positivo. Se usará `type`, no el signo. |
| Tipo de operación | — | `operationType`: `PIX`, `CARTAO` (compra con débito), `RESGATE_APLIC_FINANCEIRA` (rescate de inversión / Caixinha). |
| Contraparte de Pix | Parcial | ✅ `paymentData.payer` / `receiver` con **nombre, documento (CPF/CNPJ), banco, agencia y cuenta** en todas. **No hay clave Pix.** Las cuentas propias se reconocerán por **CPF + banco/cuenta**, no por clave Pix. |
| Comercio | — | ✅ `merchant` con `businessName`, `cnpj`, `cnae` y `category`: base sólida para reglas por comercio. |
| Aportes y rescates de Caixinha | — | ✅ Los dos llegan con `operationType: RESGATE_APLIC_FINANCEIRA` (**también los aportes**). Se distinguen por `type` y descripción: **aporte = `DEBIT` «Aplicação RDB»**, **rescate = `CREDIT` «Resgate RDB»**. D4 se apoya en eso, no en `operationType`. |
| Tarjeta de crédito | Transacciones con `creditCardMetadata` y facturas | La cuenta de tarjeta existe, autorizada, con 0 transacciones y 0 facturas: **aún no se ha usado**. Se medirá cuando haya compras. |
| `PENDING → POSTED` conserva id | Sí | Sin datos: todo llegó `POSTED` y no hay tarjeta todavía. |
| Cuotas | — | Sin datos (depende de la tarjeta). |
| Paginación y filtros v2 | — | Una sola página (365, `next: null`). Acepta `createdAtFrom`; **rechaza `from`, `pageSize` y `updatedAtFrom`**. Sin filtro por actualización, el servidor descarga el histórico completo en cada refresco (una vez al día, poco volumen) para no perder cambios de estado. |
| Histórico | ~12 meses | **≈ 6 meses** (primer movimiento 2026-06-14). |
| Fechas | — | `date` con hora real en UTC (no medianoche): la conversión a `America/Sao_Paulo` es fiable. Llegan ordenadas de más reciente a más antigua. |
| Transferencias entre cuentas propias | — | ✅ Pix con `category: "Same person transfer"` y el mismo CPF como pagador y receptor. |
| Webhooks en uso personal | Dudoso | No probado: D2 ya no los necesita. |
| Leer el item no gasta cuota | Solo el PATCH consulta al banco | No contradicho; se verifica en Fase 5 con el uso horario. |
