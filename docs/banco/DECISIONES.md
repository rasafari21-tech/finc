# Decisiones de la integración bancaria

Registro de decisiones aprobadas por el propietario de FINC. Cada una cambia el
diseño; para revertirla hay que volver a este documento, no al código.

| # | Decisión | Motivo | Consecuencia |
|---|---|---|---|
| D1 | Pasarela mínima en **Cloudflare Workers + D1 + Cron** (plan gratuito). La PWA sigue estática. | FINC no tiene servidor y la sincronización sin abrir la app, la custodia del secreto de Pluggy, los webhooks y el push lo exigen. | Primera tecnología nueva. El servidor recoge y guarda; **no clasifica ni contabiliza**. |
| D2 | Objetivo **tiempo real**: webhook → sincronización inmediata, más sondeo horario de respaldo. | Requisito del propietario. | Meu Pluggy anuncia refresco cada 24 h. Si la Fase 4 lo confirma, se para y se presentan opciones de pago antes de la Fase 5. |
| D3 | Auto-registro **solo si es inequívoco**: regla bancaria con techo y categoría, y ninguna regla núcleo interactiva (FORCE, CONFIRMAR, REQUIRE_EVIDENCE, DENY). | Las reglas núcleo existen para que nada entre sin que lo veas. | Lo demás va a «Pendientes» con la propuesta precargada. |
| D4 | **Cachinha igual que hoy**: aporte = gasto de Reserva o Inversión con `destinoId: 'cachinha'`; rescate = movimiento interno. | Conserva el significado actual de los techos. | La regla de Cachinha va por delante de la de «cuentas propias». |
| D5 | Pix recibidos de terceros = **ingreso informal** con la selección por defecto (Inversión + Reserva). Un pagador marcado como «nómina» **se concilia** con el `ingreso-normal` del mes. | El ingreso normal ya entra solo el día 1; importar el sueldo lo duplicaría. | Diferencia de importe en la nómina → Pendientes. |
| D6 | Compras a plazos: **cada cuota en el mes de su factura**. | Es lo verificable: así lo ve el banco. | Ningún importe futuro inventado. |
| D7 | Reembolsos y estornos = **ingreso informal**. | No tocar `recalcularTotales`, el cálculo central. | Un reembolso rellena techos en vez de restar del gasto original. |
| D8 | Movimiento fechado en un mes ya cerrado = **se anota en el mes abierto** con su fecha real referenciada. | El archivo cerrado es inmutable (R-18). | Mismo criterio que las correcciones manuales actuales. |
