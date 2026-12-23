<p align="center">
  <img src="assets/logo.svg" width="120" alt="EventOps logo"/>
</p>
<h1 align="center">EventOps — Logística de Eventos Offline-First</h1>

<p align="center">
  <a href="https://github.com/rechimonth/eventops/actions"><img src="https://github.com/rechimonth/eventops/actions/workflows/build.yml/badge.svg" alt="CI"/></a>
</p>

<p align="center">
  <strong>Prototipo móvil de logística de eventos con base offline-first: invitados, proveedores, presupuestos, cronograma y control de accesos.</strong>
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

Con `EXPO_PUBLIC_USE_MOCKS=true` la app usa datos de demostración (15 invitados, 3 proveedores y Gantt demo). No requiere Supabase ni claves. En Expo Go los datos LokiJS de demo son volátiles; no uses este modo para datos reales.

## Arquitectura actual

```mermaid
flowchart TD
    UI["React Native + Expo Router"] --> LIVE["LiveProvider / repositorio"]
    UI --> MOCK["MockProvider (demo explícita)"]
    LIVE --> LOCAL["WatermelonDB · SQLite Android / IndexedDB web"]
    LOCAL <--> SYNC["Motor de sincronización · cursor · lotes · LWW"]
    SYNC <--> SB["Supabase · Postgres · Auth · RLS"]
    UI --> API["Express · JWT"]
    API --> AI["Groq · funciones IA"]
    API --> MP["Webhook Mercado Pago · inbox verificado"]
```

La implementación móvil está en `app/` y `src/`. No existe aún un cliente Tauri/desktop independiente ni una carpeta `apps/mobile`; `packages/core-logic` contiene por ahora el contrato `IStorageProvider`, no una biblioteca de negocio completa compartida.

## El diferencial: red hostil por diseño

**CI y builds.** GitHub Actions ejecuta instalación, pruebas de lógica, RLS, LWW, sincronización y TypeScript. El job EAS corre en PRs y en `main` cuando existe `EXPO_TOKEN`. El perfil `preview` tiene mocks activados y sirve para demo; el perfil `staging` genera un APK interno con `EXPO_PUBLIC_USE_MOCKS=false` y necesita un `projectId` EAS real más las variables de Supabase de staging configuradas en EAS.

**Operación sin conexión.** En Android nativo, WatermelonDB/SQLite es la base local; Supabase es la fuente remota al sincronizar. Las bajas se propagan como tombstones `is_deleted`, los conflictos usan `last_write_at` y `updated_at` de servidor, y la cola tiene backoff exponencial de 3 minutos, tope de 30 minutos y 16 intentos antes de cuarentena. La sesión se guarda con SecureStore en builds nativos. Web/Expo Go no se deben usar con datos reales hasta cerrar la estrategia de cifrado de clave local.

## Módulos

| Módulo | Qué hace |
|---|---|
| Logistics Engine | Motor local que recalcula dependencias y detecta colisiones. La notificación real a proveedores todavía no está conectada |
| Shadow Budgeting | +20 % imprevistos + IVA real por gasto (`src/logistics/budget.ts`) |
| QR Check-in | Proveedores avanzan `pending → … → load_in → live → load_out → done`; escribe en WatermelonDB (offline-first) y `late`/`cancelled` no se reinician |
| Cotizador Inverso | Briefing estandarizado (texto + PDF + link) que obliga al proveedor a responder si entra en presupuesto |
| Info Diet | Roles: presupuesto y timeline interno ocultos a familia/invitados |
| Auditoría | Bitácora de cambios escrita por triggers Postgres; diffs redactados para no exponer nombres, teléfonos, dietas, slugs RSVP ni tokens QR; viaja al espejo local por pull (pull-only) |
| Seating Plan | MVP de asignación por toque y control básico de capacidad; drag-and-drop y editor visual siguen pendientes |
| Boundary Manager | 3 respuestas diplomáticas ante familiares/proveedores difíciles |
| RSVP / WhatsApp | El endpoint registra confirmaciones por slug y el panel cuenta pendientes. El envío automático por WhatsApp y la recepción de mensajes no están implementados |

## Próximos objetivos de arquitectura

- Extraer lógica de dominio probada a `packages/core-logic` y completar adaptadores reales de almacenamiento.
- Crear un cliente web/desktop solo después de definir cifrado local, autenticación y sincronización multi-dispositivo.
- Completar el Kiosk público, álbum de fotos y automatizaciones de mensajería; hoy son parciales o placeholders.

## Estado de lanzamiento

Esta rama es una candidata de integración, no una versión de producción. Antes de publicar: configurar un EAS projectId real y `EXPO_TOKEN`, compilar Android con `EXPO_PUBLIC_USE_MOCKS=false`, aplicar migraciones en Supabase staging, validar dos tenants y roles reales, y revisar la política de cifrado para web. El webhook de Mercado Pago almacena notificaciones verificadas como `verified_unmapped`; no concede suscripciones ni acceso hasta completar el mapeo de producto/tenant. Las migraciones `0018` y `0019` normalizan alícuotas de IVA a fracciones y eliminan PII/capabilities de la bitácora histórica y futura.

## Scripts

| Comando | Uso |
|---|---|
| `npm run test:logic` | Jest: lógica pura (budget, gantt, backoff, mapping, LWW, equipo…) |
| `npm run test:rls` | Aislamiento RLS (PGlite, roles + claims reales) |
| `npm run test:lww` | Last-Write-Wins aplicado en la base (PGlite) |
| `npm run test:rls:pg` | RLS sobre PostgreSQL real (clúster temporal o `PGHOST`) |
| `npm run test:sync:pg` | Sync bidireccional con dos usuarios (PGlite + código real) |
| `npm run test:sync:wm` | Sync con WatermelonDB real (LokiJS) |
| `npm run typecheck` | `tsc --noEmit` |
| `powershell scripts/verify.ps1` | Verificación sin dependencias |
| `powershell scripts/setup.ps1` | Instalación resiliente |
