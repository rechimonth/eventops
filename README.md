<p align="center">
  <img src="assets/logo.svg" width="120" alt="EventOps logo"/>
</p>
<h1 align="center">EventOps — Logística de Eventos Offline-First</h1>

<p align="center">
  <a href="https://github.com/rechimonth/eventops/actions"><img src="https://github.com/rechimonth/eventops/actions/workflows/build.yml/badge.svg" alt="CI"/></a>
</p>

<p align="center">
  <strong>Un ERP de logística para bodas y eventos masivos: Gantt en tiempo real, check-in de proveedores por QR y presupuestos con imprevistos, funcionando sin Wi-Fi en el salón.</strong>
</p>

<p align="center">
  <img src="assets/banner.svg" width="100%" alt="EventOps banner"/>
</p>

## Pantallas

| Zen (planificación) | Mission Control (día del evento) | Kiosk (invitados) |
|---|---|---|
| <img src="assets/screen-zen.svg" width="220" alt="Modo Zen"/> | <img src="assets/screen-mission.svg" width="220" alt="Mission Control"/> | <img src="assets/screen-kiosk.svg" width="220" alt="Kiosk invitados"/> |

## Demo en 3 minutos (sin backend)

```powershell
npm install --prefer-offline --no-audit --no-fund --legacy-peer-deps
$env:EXPO_PUBLIC_USE_MOCKS = "true"
npx expo start
```

Con `EXPO_PUBLIC_USE_MOCKS=true` la app usa datos locales (15 invitados, 3 proveedores, Gantt demo). Sin Supabase, sin keys, sin red. Escanea el QR con Expo Go.

## Arquitectura

```mermaid
flowchart LR
    UI[React Native + Expo\nZen / Mission Control / Kiosk] <--> STORE[Zustand\nmodo + rol + sync UI]
    UI <--> WM[WatermelonDB\ncaché local + retry queue]
    WM <-->|pull/push · LWW por updated_at| SB[(Supabase · SSOT\nEvents · Guests · Providers\nBudget · Timeline · AuditLogs)]
    UI -->|fetch/POST| AI[Microservicios Node.js\nBoundary · Scraper · RSVP chase\nGroq Llama 3 8B]
    AI --> SB
    LAND[Landing invitación web\ncountdown · mapa · RSVP] --> SB
```

## El diferencial: red hostil por diseño

**Problema 1 — el build local moría por timeout.** El `npm install` de Expo no terminaba con red inestable. Solución: `scripts/setup.ps1` resiliente (caché agresivo, 3 reintentos, fallback pnpm/yarn) + **CI que compila por nosotros**: `.github/workflows/build.yml` (`npm ci` → `test:logic` → `typecheck` → `eas build preview`). Solo hace falta red para `git push`.

**Problema 2 — el Wi-Fi del salón falla el día del evento.** Solución offline-first real: WatermelonDB como fuente local, **prohibido el DELETE** (soft delete `is_deleted`), conflictos **Last-Write-Wins** por `updated_at`, y **dead-letter queue con exponential backoff** (3 min · 2ⁿ, 24 intentos). Semáforo en UI: 🟢 Sincronizado · 🟡 Guardado Local · 🔴 Error de Sync. La sesión de Supabase se persiste en AsyncStorage: reiniciar la app no expulsa al usuario (antes GoTrue caía a memoria en React Native y el arranque sin red pedía login).

## Retención del limitador y poda programada

`private.api_rate_limits` guarda un contador por IP y ventana de 60 s. Sin poda crece para siempre, así que la migración `0021_schedule_rate_limit_prune.sql` registra un job de **pg_cron** (`eventops-prune-api-rate-limits`) que ejecuta `select public.prune_api_rate_limits(172800)` **cada 15 minutos**.

| Parámetro | Valor | Por qué |
|---|---|---|
| Retención | 48 h (172800 s) | La ventana es de 60 s: 48 h de buckets inactivos sobran para investigar abuso y mantienen la tabla chica |
| Frecuencia | `*/15 * * * *` | Borrar es barato y no compite con el camino crítico del limitador |
| Rango admitido | 1 h … 30 días | La función rechaza fuera de rango con `22023` |

`public.ensure_rate_limit_prune_job(retention, schedule)` es **idempotente** (reemplaza el job si ya existe, no duplica) y **solo la ejecuta el rol que migra**: `anon`, `authenticated` y `service_role` no tienen `EXECUTE`. Programar jobs es una capacidad de operador, no de la app.

Sin pg_cron (PGlite/WASM en tests, imágenes `postgres` sin extensiones) la migración **no falla**: detecta la ausencia de la API, devuelve `pg_cron_unavailable` y lo avisa por `NOTICE`. En Supabase, si el job desaparece o querés cambiar la retención, ejecutá desde el SQL Editor:

```sql
select public.ensure_rate_limit_prune_job();        -- 48 h, cada 15 min
select public.ensure_rate_limit_prune_job(86400);   -- 24 h
```

## RSVP público del invitado (sin cuenta)

El invitado abre `eventops://rsvp/<slug>` y responde sin iniciar sesión. La
**capability es el slug**: no viaja ningún JWT y la app nunca usa `service_role`
ni lee la base local. El backend resuelve todo con `guest_invitation_by_slug`
(lista blanca de seis columnas, `service_role`-only) y el `POST /rsvp` acotado al
slug exacto.

| Paso | Endpoint | Si falla |
|---|---|---|
| Ver la invitación | `GET /rsvp/:slug` | 400 slug · 404 no existe · 503 RPC caída · 429 rate-limit |
| Confirmar o rechazar | `POST /rsvp` (`{slug,status,dietary?}`) | 400 slug/estado · 404 no existe · 429 |

Reglas que el cliente respeta (`src/lib/rsvpClient.ts`, `app/rsvp/[slug].tsx`):

- **Nunca inventa datos.** Sin `EXPO_PUBLIC_API_URL`/`EXPO_PUBLIC_AI_API` responde
  `no_backend`; no hay mocks de RSVP. Un nombre o una mesa de demo en la pantalla
  de un invitado real sería peor que un error visible.
- **Lista blanca estricta:** si el backend agrega columnas, se descartan; un tipo
  inesperado invalida la respuesta entera (`bad_response`).
- **La dieta no se borra sola:** si el invitado no escribe nada, `dietary` se
  omite del cuerpo y el backend conserva la dieta ya guardada.
- El guard de `AuthProvider` deja pasar `rsvp` sin sesión (igual que `invite`), y
  la pantalla no importa Supabase, WatermelonDB ni el almacenamiento local.

### Compartir la invitación (organizador)

Cada invitado nace con un `invite_slug` de 128 bits. En **Gestión de invitados**
cada fila muestra su enlace y un botón **Compartir** que abre el menú del sistema
con el mensaje ya armado (`src/live/inviteShare.ts`, puro y testeado).

- El enlace se compone como `<EXPO_PUBLIC_INVITE_BASE_URL>/<slug>`, con la misma
  semántica que `INVITE_BASE_URL` del backend (la base **incluye** la ruta de la
  landing, p. ej. `https://mi-boda.eventops.app/invitado`).
- Sólo se acepta `https` (o `http` contra `localhost` en desarrollo). Una base
  mal escrita **no** se degrada en silencio a deep link: la fila muestra el error,
  porque un enlace que sólo abre con la app instalada enviado como si fuera web
  es peor que no enviarlo.
- Sin base configurada comparte `eventops://rsvp/<slug>` y advierte que es un
  enlace de app.

### Rotar el enlace de un invitado

Cada fila tiene **Rotar enlace**: pide confirmación nativa y genera un
`invite_slug` nuevo (`src/live/inviteRotation.ts`). Sirve para revocar una
capability filtrada.

- El enlace anterior deja de funcionar **cuando la rotación se sincroniza**: la
  escritura es local-first, así que hasta que el push llega a Supabase el backend
  todavía acepta el slug viejo. La UI lo dice explícitamente.
- Rotar sólo cambia la capability: nombre, teléfono, mesa y RSVP quedan intactos.
- Si el invitado no tiene un slug válido, la app **no inventa** uno: falla y pide
  revisar el registro.

### Abrir el enlace en la app (Universal/App Links)

Si el invitado tiene EventOps instalada, el mismo enlace web abre la app y cae en
la pantalla de RSVP en vez de en el navegador (`src/live/appLinks.ts`,
`app/[...rest].tsx`).

- El host **no** se escribe en `app.json`: sale de `EXPO_PUBLIC_INVITE_BASE_URL` en
  build time. `plugins/withInviteAppLinks.js` lo traduce a
  `ios.associatedDomains = ["applinks:<host>"]` y a un intent-filter Android con
  `autoVerify` y `pathPrefix` derivado de la ruta de la landing.
- Sin base configurada el plugin no agrega nada; con una base inválida (`http`,
  puerto, query, comodín en el host) **el build falla**. Publicar un entitlement
  que nunca verifica es peor que no tenerlo.
- La URL entrante se traduce a `/rsvp/<slug>` sólo si coincide con la base; si no,
  la ruta catch-all explica el motivo en vez de mostrar una pantalla vacía. Sin
  base configurada no se adivina nada.
- El backend publica `/.well-known/apple-app-site-association` y
  `/.well-known/assetlinks.json` desde `APPLE_TEAM_ID`, `ANDROID_CERT_SHA256` e
  `INVITE_BASE_URL`. Si falta un dato o no tiene formato válido, responde **404**:
  nunca se publica un documento con relleno.

## Cobros con Mercado Pago (organizador)

El organizador genera un cobro para su evento con `POST /payments/checkout`
(JWT del usuario). El backend comprueba la pertenencia con el cliente del usuario
(RLS, nunca `service_role`), crea una preferencia de Mercado Pago con
`external_reference = event_id` y devuelve `initPoint` (checkout) y
`sandboxInitPoint`. Cuando el invitado paga, Mercado Pago notifica
`POST /webhooks/mercadopago`; el pago queda enlazado a ese evento por
`external_reference` y aparece en el panel de COBROS del dueño.

Cuerpo: `{ eventId, amount, currency, title? }` (`amount` > 0, `currency` ISO
4217, `title` opcional). Respuestas: `201` con `preferenceId`/`initPoint`,
`400` por cuerpo inválido, `403` si el evento no es del usuario, `502` si
Mercado Pago falla y `503` si falta configuración.

En la app, la sección **COBROS** del dashboard tiene el formulario "Generar
cobro": importe escrito a mano (con vista previa de lo que se va a cobrar),
moneda, y al confirmar comparte el `initPoint` por el menú del sistema. La
interpretación del importe vive en `src/payments/checkout.ts` (puro): acepta
`1.500`, `1500,50` o `$ 1.234.567,89`; nunca redondea en silencio.

Variables de entorno del backend:

- `MERCADOPAGO_ACCESS_TOKEN` — token de la cuenta que cobra. Sin él, el
  endpoint responde `503` (no inventa preferencias).
- `MERCADOPAGO_NOTIFICATION_URL` — URL https pública del webhook. Sin ella el
  pago se crea pero Mercado Pago no avisa (se usa el webhook de la cuenta).
- `MERCADOPAGO_BACK_URL` — URL https de retorno para el invitado tras pagar
  (opcional; activa `auto_return = approved`).
- `MERCADOPAGO_WEBHOOK_SECRET` — secreto de firma del panel (ya requerido por
  el webhook, HITO 70).

## Módulos

| Módulo | Qué hace |
|---|---|
| Logistics Engine | Gantt que recalcula dependientes y marca colisiones; si maquillaje +30 min, avisa al fotógrafo |
| Shadow Budgeting | +20 % imprevistos + IVA real por gasto (`src/logistics/budget.ts`) |
| QR Check-in | Proveedores avanzan `pending → … → load_in → live → load_out → done`; escribe en WatermelonDB (offline-first) y `late`/`cancelled` no se reinician |
| Cotizador Inverso | Briefing estandarizado (texto + PDF + link) que obliga al proveedor a responder si entra en presupuesto |
| Info Diet | Roles: presupuesto y timeline interno ocultos a familia/invitados |
| Auditoría | Bitácora de cada alta/edición/baja escrita por triggers en Postgres; viaja al espejo local por pull (pull-only) y se consulta sin red |
| Seating Plan | Asignación a mesas con control de sobrecupo (misma data en nativo y web) |
| Boundary Manager | 3 respuestas diplomáticas ante familiares/proveedores difíciles |
| WhatsApp Ops | Persigue RSVP pendientes; `"Voy, soy celíaco"` → DB vía `POST /rsvp` |

## Monorepo desktop (roadmap)

`apps/mobile` (Expo, actual) · `apps/desktop` (Vite + React + Tauri) · `packages/core-logic` (`syncEngine`, `dataClient`, `budget`, `gantt` compartidos al 100 %). El Dashboard consume `IStorageProvider` sin saber si corre en Android o Windows — ver `packages/core-logic/src/IStorageProvider.ts`.

## Scripts

| Comando | Uso |
|---|---|
| `npm run test:logic` | Jest: lógica pura (budget, gantt, backoff, mapping, LWW, equipo…) |
| `npm run test:rls` | Aislamiento RLS (PGlite, roles + claims reales) |
| `npm run test:lww` | Last-Write-Wins aplicado en la base (PGlite) |
| `npm run test:prune` | Poda programada del limitador: retención 48 h + job de pg_cron |
| `npm run test:rls:pg` | RLS sobre PostgreSQL real (clúster temporal o `PGHOST`) |
| `npm run test:sync:pg` | Sync bidireccional con dos usuarios (PGlite + código real) |
| `npm run test:sync:wm` | Sync con WatermelonDB real (LokiJS) |
| `npm run typecheck` | `tsc --noEmit` |
| `powershell scripts/verify.ps1` | Verificación sin dependencias |
| `powershell scripts/setup.ps1` | Instalación resiliente |
