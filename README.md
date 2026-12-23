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

**CI y builds.** GitHub Actions ejecuta instalación, pruebas de lógica, RLS, LWW, sincronización y TypeScript. En PRs valida además el perfil de staging y prueba los guards fail-closed. El APK real no se presenta como un check verde cuando no se ejecutó: se genera desde el workflow manual `EventOps staging`, que exige credenciales y un proyecto EAS real. El perfil `preview` se reserva para demo; `staging` genera un APK interno con `EXPO_PUBLIC_USE_MOCKS=false` y variables del entorno EAS `preview`.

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
| Seating Plan | Plano de mesas M1/M2/M3 con ocupación visible, capacidad validada y asignación/movimiento persistente por invitado; sigue siendo selección táctil, no drag-and-drop libre |
| Boundary Manager | 3 respuestas diplomáticas ante familiares/proveedores difíciles |
| RSVP público | Ruta `app/rsvp/[slug]` sin inicio de sesión, POST al backend con capability individual, estados 429/503 y confirmación solo tras respuesta exitosa. El organizador puede compartir el enlace desde la ficha del invitado |
| Kiosk live | Panel offline-first con invitados del evento activo, búsqueda, filtros y contadores RSVP; solo miembros validados pueden verlo, staff es lectura y owner/manager puede confirmar |
| WhatsApp | El envío automático y la recepción de mensajes siguen sin estar implementados |

## Próximos objetivos de arquitectura

- Extraer lógica de dominio probada a `packages/core-logic` y completar adaptadores reales de almacenamiento.
- Crear un cliente web/desktop solo después de definir cifrado local, autenticación y sincronización multi-dispositivo.
- Completar el Kiosk público, álbum de fotos y automatizaciones de mensajería; hoy son parciales o placeholders.

## Staging operativo (etapa 1)

La rama incorpora un flujo manual y fail-closed para validar el backend de staging y generar un APK instalable. No usa credenciales ni proyectos de producción.

### Configuración única

**Expo / EAS**
1. Crear o vincular el proyecto EventOps en Expo con `npx eas-cli@28.5.0 project:init` (o desde el dashboard). No inventar un UUID.
2. Crear la variable de repositorio GitHub Actions `EAS_PROJECT_ID` con el UUID real del proyecto EAS.
3. En Expo → Project → Environment variables → `preview`, configurar:
   - `EXPO_PUBLIC_SUPABASE_URL`: URL HTTPS del proyecto Supabase de staging.
   - `EXPO_PUBLIC_SUPABASE_ANON_KEY`: clave pública/anon de ese mismo proyecto.
   - `EXPO_PUBLIC_USE_MOCKS=false`.
4. Crear el secret GitHub Actions `EXPO_TOKEN` con un token Expo que tenga acceso al proyecto.

**Supabase**
1. Crear un proyecto Supabase separado para staging. No reutilizar la base de producción.
2. Definir variables GitHub Actions:
   - `SUPABASE_STAGING_PROJECT_REF`: ref del proyecto de staging.
   - `SUPABASE_PRODUCTION_PROJECT_REF`: ref del proyecto productivo; se usa únicamente como guard de seguridad.
3. Crear secrets GitHub Actions:
   - `SUPABASE_ACCESS_TOKEN`: token de acceso personal de Supabase.
   - `SUPABASE_DB_PASSWORD_STAGING`: contraseña de la base de staging.

No se deben guardar tokens, contraseñas, service-role keys ni archivos `.env` en Git.

### Ejecución

**Nota:** GitHub solo permite disparar `workflow_dispatch` cuando el archivo del workflow ya existe en la rama por defecto. Como esta implementación vive en el PR #1 y todavía no se fusionó, el botón **EventOps staging → Run workflow** aparecerá después de integrar esta etapa en la rama por defecto. Hasta ese momento el PR sí valida el preflight estático en CI, pero no intenta conectarse a EAS ni a Supabase remoto.

En GitHub → Actions → **EventOps staging** → Run workflow:

- `apply_supabase_migrations=false` (por defecto): ejecuta pruebas, preflight, revisa las migraciones pendientes con `supabase db push --dry-run` y genera el APK Android de staging.
- `apply_supabase_migrations=true`: además aplica las migraciones pendientes al proyecto cuyo ref está configurado como staging. El workflow rechaza la ejecución si ese ref coincide con el ref de producción.

El APK queda publicado como artefacto de build en Expo EAS. Esta automatización no instala ni prueba el APK en un teléfono: después de descargarlo hay que instalarlo en un Android real y probar arranque, login, modo avión, reconexión, cambio de usuario, QR y sincronización. Tampoco aplica migraciones automáticamente en cada push.

El preflight local se ejecuta con `npm run preflight:staging`; sus casos de seguridad se prueban con `npm run test:staging-preflight`. El modo `--require-live` se ejecuta dentro de `eas env:exec preview`, de modo que valida los valores realmente configurados en EAS sin imprimirlos.

## Backend API — operación y confiabilidad (etapa 2)

El proceso Express se compila y ejecuta de forma independiente de Expo:

```bash
npm run build:server
npm run start:server
```

También se puede desplegar como contenedor:

```bash
docker build -t eventops-backend .
docker run --rm -p 8787:8787 --env-file .env eventops-backend
```

El `Dockerfile` usa Node 22, una build multi-stage, dependencias de producción solamente en la imagen final y usuario no root. El contenedor escucha en `0.0.0.0:$PORT` (por defecto 8787).

**Health probes**
- `GET /health/live`: comprueba que el proceso responde; no depende de Supabase.
- `GET /health/ready`: comprueba conectividad y la función `backend_healthcheck()` de Supabase. Requiere aplicar `0020_backend_reliability.sql`.

**Rate limiting compartido.** Las rutas AI limitan 10 solicitudes/minuto por IP y bucket; RSVP limita 20/minuto. El contador es atómico en PostgreSQL (`private.api_rate_limits`) mediante `consume_api_rate_limit()`, por lo que se comparte entre réplicas y reinicios. La clave de cliente se guarda como HMAC-SHA256; no se almacena la IP en la tabla. Si Supabase no está disponible, la API responde 503 (`rate_limit_unavailable`) en vez de desactivar el límite. La migración también agrega `prune_api_rate_limits()`; debe invocarse desde un scheduler diario si se habilita el servicio de forma sostenida. La limpieza no se ejecuta en cada request.

**Proxy y seguridad.** `TRUST_PROXY_HOPS` es 0 por defecto. Solo debe ajustarse al número exacto de proxies confiables que sobrescriben `X-Forwarded-For`; configurarlo mal permite falsificar la IP que usa el rate limiter. `RATE_LIMIT_HASH_SECRET` es opcional, pero en despliegues duraderos conviene configurar un secreto aleatorio propio de al menos 32 bytes para mantener las claves estables aunque se rote la service-role key.

**Observabilidad y shutdown.** Cada request recibe o genera `X-Request-Id`; los logs JSON incluyen método, ruta sin query, estado y duración. No registran cuerpo, IP, query string ni credenciales. Los errores internos se registran por clase/categoría, nunca por mensaje o stack. `SIGTERM`/`SIGINT` detienen la aceptación y esperan hasta 10 segundos antes de cerrar conexiones pendientes. Las llamadas a Groq, DuckDuckGo y Mercado Pago tienen timeout propio.

**Mercado Pago.** La consulta de pago tiene timeout de 8 segundos y los eventos siguen persistidos de forma idempotente. La verificación y el almacenamiento no conceden entitlements: se mantienen como `verified_unmapped` hasta que se implemente y pruebe el vínculo producto/tenant/suscripción.

Variables adicionales de backend: `TRUST_PROXY_HOPS` y `RATE_LIMIT_HASH_SECRET`. Mantener `SUPABASE_SERVICE_ROLE_KEY`, `MERCADOPAGO_ACCESS_TOKEN`, `MERCADOPAGO_WEBHOOK_SECRET` y `GROQ_API_KEY` exclusivamente en el entorno del servidor; nunca usar prefijo `EXPO_PUBLIC_` ni incluirlos en la app móvil.

## Experiencia frontend (etapa 3)

### Confirmación RSVP sin cuenta
La ruta pública `/rsvp/:slug` permite a un invitado ver su invitación y confirmar o declinar asistencia sin crear una cuenta. El slug individual es una capability URL-safe. `GET /rsvp/:slug` consulta `guest_invitation_by_slug()` y devuelve solo seis campos allowlist: nombre del invitado, nombre/fecha/lugar del evento, mesa y estado RSVP. La función `SECURITY DEFINER` es ejecutable únicamente por `service_role`; el cliente no obtiene acceso a las tablas `guests` o `events`. No se exponen teléfonos, dietas, slug, QR, presupuesto, cronograma ni auditoría. `POST /rsvp` registra el estado mediante `rsvp_by_slug()`.

La pantalla muestra una confirmación únicamente cuando el backend responde correctamente. Los errores 404, 429 y 502/503 se traducen a mensajes seguros; un timeout o una desconexión nunca se presenta como una confirmación exitosa.

Desde la gestión de invitados, owner/manager puede compartir el enlace individual con el diálogo nativo del dispositivo. Configurar en EAS el entorno `preview` (o el entorno de build correspondiente):

- `EXPO_PUBLIC_BACKEND_URL`: base HTTPS del servidor Express (ej. `https://api.eventops.app`). Si no se define, se mantiene compatibilidad con `EXPO_PUBLIC_AI_API`.
- `EXPO_PUBLIC_RSVP_BASE_URL`: base HTTPS de la ruta web pública (ej. `https://app.eventops.app/rsvp`). El enlace final agrega el slug. Debe apuntar a una app Expo Router web desplegada que sirva la ruta `/rsvp/:slug`.

No se deben poner tokens de Supabase ni service-role keys en estas variables.

### Kiosk live para el equipo del evento

La ruta `/(guest)/kiosk` ya no devuelve un placeholder en modo live. Usa `LiveProvider` y el evento seleccionado, muestra nombre/fecha/lugar, invitados, mesa, nota alimentaria y estado RSVP. Incluye búsqueda por nombre o mesa, filtros por estado y contadores en vivo. La lectura funciona desde la base local offline-first del usuario y sincroniza a través del motor existente.

El acceso live requiere que `LiveProvider` valide un rol de miembro del evento. Owner y manager pueden confirmar asistentes; staff solo tiene lectura. No se muestran presupuesto ni cronograma. El modo mock sigue disponible, explícitamente marcado como demo local.

Esto no es una pantalla pública anónima para mostrar el listado completo de invitados. Los asistentes sin cuenta reciben únicamente sus propios datos a través del link individual `/rsvp/:slug`.

### Seating planner con capacidad
El plano se integra al panel live del organizador. Muestra ocupación y lugares disponibles de las mesas predefinidas, permite seleccionar una mesa y asignar/mover invitados; la operación se persiste en WatermelonDB y luego sincroniza. La capa de dominio impide asignar invitados desconocidos o sobrepasar la capacidad de las mesas conocidas.

La interfaz actual es táctil/accesible (selección de mesa y acción por invitado); no implementa todavía drag-and-drop libre, mesas personalizadas ni posiciones editables. Para esas capacidades hace falta definir y persistir el layout de salón, no solo el `table_id` de cada invitado.

### Límites funcionales que siguen abiertos
- No existe un kiosk público anónimo que revele el listado completo de invitados; se evita exponer datos de todo el evento mediante un link compartido. Los asistentes sin cuenta usan su invitación individual.
- Álbum y subida de fotos siguen siendo un placeholder: no se habilitó Storage ni una política de carga moderada.
- WhatsApp no envía mensajes; solo existe el conteo de pendientes de RSVP.


## Seguridad de la cola de colaboradores (etapa 4)

La cola offline de cambios de rol/baja y su cuarentena se guardan cifradas en el dispositivo cuando está instalada la clave local. Reutilizan AES-256-GCM y el sobre enc1 existente, vinculado al contexto AAD event_members.payload.

- Se cifran tanto las operaciones pendientes como las rechazadas permanentemente. Los identificadores del evento/usuario y los detalles de la operación no quedan visibles en el JSON de AsyncStorage.
- Las colas antiguas en JSON plano siguen siendo legibles. Cuando existe la clave, la primera escritura posterior las vuelve a guardar cifradas.
- Si falta la clave original, se restaura otra clave o el contenido está dañado, la cola se marca como bloqueada/no disponible. El contador se muestra como desconocido, no como cero; no se drena, no se interpreta como vacía y no se sobrescribe.
- Antes de drenar cambios hacia Supabase se comprueba que se puedan abrir ambas colas. Los fallos permanentes se guardan en cuarentena antes de actualizar la cola activa.
- El outbox se integra al coordinador de conectividad: se vuelve a intentar al arrancar, al reconectar y periódicamente mientras la app está activa. Sin sesión autenticada se conserva pendiente.
- El panel espera a que LiveProvider termine de inicializar SecureStore antes de leer el outbox, evitando un falso estado bloqueado durante el arranque.
- El panel de colaboradores indica si el cifrado no está disponible en el entorno, si detecta una cola legacy o si hay contenido bloqueado.

En Expo Go, web o modo de pruebas, si la inicialización local no instala una clave de cifrado, el almacenamiento sigue siendo texto plano y el panel lo advierte. Para datos reales se debe usar un build nativo con SecureStore inicializado y conservar la clave original del dispositivo. La recuperación de una cola cifrada no es posible usando una clave diferente.

Esta etapa no agrega tablas ni migraciones de Supabase: protege las intenciones pendientes en el almacenamiento local. La validación automatizada cubre cifrado, compatibilidad legacy, clave ausente/ajena, cuarentena bloqueada y contenido corrupto; todavía hace falta verificar recuperación de la clave en un dispositivo Android real.

## Validación en Android físico

Guía de instalación del APK de staging, persistencia de SecureStore y pruebas offline/online: [docs/ANDROID_DEVICE_VALIDATION.md](docs/ANDROID_DEVICE_VALIDATION.md).

## Estado de lanzamiento

Esta rama es una candidata de integración, no una versión de producción. Antes de publicar: configurar un EAS projectId real y `EXPO_TOKEN`, compilar Android con `EXPO_PUBLIC_USE_MOCKS=false`, aplicar migraciones en Supabase staging, validar dos tenants y roles reales, y revisar la política de cifrado para web. El webhook de Mercado Pago almacena notificaciones verificadas como `verified_unmapped`; no concede suscripciones ni acceso hasta completar el mapeo de producto/tenant. Las migraciones `0018` y `0019` normalizan alícuotas de IVA a fracciones y eliminan PII/capabilities de la bitácora histórica y futura. La migración `0020` crea el rate limiter compartido y el RPC de readiness; la `0021` agrega lectura pública de la invitación por capability con una lista cerrada de columnas. Ambas deben aplicarse en Supabase staging antes de desplegar el backend.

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
