<p align="center">
  <img src="assets/logo.svg" width="104" alt="Logo de EventOps" />
</p>

<h1 align="center">EventOps</h1>

<p align="center">
  <strong>Logística de eventos. Planificación clara. Operación resiliente.</strong>
</p>

<p align="center">
  <a href="https://github.com/rechimonth/eventops/actions/workflows/build.yml">
    <img src="https://github.com/rechimonth/eventops/actions/workflows/build.yml/badge.svg" alt="Estado de CI" />
  </a>
  <a href="https://github.com/rechimonth/eventops/pull/1">
    <img src="https://img.shields.io/badge/release%20candidate-Draft-orange" alt="Release candidate en borrador" />
  </a>
</p>

<p align="center">
  <img src="assets/eventops-cover.svg" width="100%" alt="Ilustración conceptual de EventOps y su consola de operación" />
</p>

<p align="center">
  <em>Una aplicación móvil offline-first para organizar invitados, proveedores, presupuestos, cronogramas y la operación del día del evento.</em>
</p>

> **Estado del proyecto:** candidato de integración en `release/eventops-2026-12-23`, con [PR #1 en estado Draft](https://github.com/rechimonth/eventops/pull/1). No está fusionado ni debe considerarse una versión de producción. Las ilustraciones de este README son diagramas conceptuales; no son capturas de la aplicación ejecutándose.

---

## Índice

- [Qué es EventOps](#qué-es-eventops)
- [Funciones principales](#funciones-principales)
- [Arquitectura](#arquitectura)
- [Cómo funciona el modo offline](#cómo-funciona-el-modo-offline)
- [Tecnologías](#tecnologías)
- [Ejecutar una demo local](#ejecutar-una-demo-local)
- [Configurar staging y Android](#configurar-staging-y-android)
- [Backend](#backend)
- [Pruebas y calidad](#pruebas-y-calidad)
- [Seguridad y protección de datos](#seguridad-y-protección-de-datos)
- [Backup y restauración local](docs/LOCAL_BACKUP.md)
- [Limitaciones conocidas](#limitaciones-conocidas)
- [Documentación](#documentación)

## Qué es EventOps

EventOps busca reunir en una sola herramienta el trabajo previo y la coordinación operativa de un evento. La aplicación está construida con React Native y Expo, con persistencia local y sincronización posterior con Supabase.

El principio central es **local-first**: la interfaz trabaja contra los datos locales y no necesita esperar una respuesta de red para registrar cada cambio. Cuando vuelve la conectividad, el motor de sincronización procesa las operaciones pendientes y actualiza los datos remotos.

El proyecto contempla dos contextos de uso:

- **Planificación:** invitados, proveedores, presupuesto, tareas y cronograma.
- **Operación:** check-in, asignaciones, estado de invitados y coordinación del equipo durante el evento.

## Funciones principales

| Área | Capacidades implementadas |
|---|---|
| Invitados y RSVP | Gestión de invitados, estado de asistencia y enlace individual para confirmar o declinar sin crear una cuenta. |
| Proveedores y check-in | Flujo de estados operativos y registro de acciones de check-in con persistencia local. |
| Cronograma | Dependencias entre tareas y detección de colisiones para ayudar a anticipar conflictos. |
| Presupuesto | Cálculo de gastos con IVA según la alícuota y margen de contingencia (*Shadow Budgeting*). |
| Plano de mesas | Ocupación, capacidad y asignación/movimiento de invitados en mesas predefinidas. |
| Kiosk del equipo | Búsqueda, filtros y contadores RSVP para miembros autorizados del evento. |
| Auditoría | Registro de cambios con datos sensibles y capabilities excluidos o redactados en los diffs. |
| Sincronización | Persistencia offline, cola de operaciones, reintentos, cursor incremental y resolución de conflictos LWW. |
| API | Endpoints independientes para salud del backend, RSVP y funciones de integración habilitadas. |

### RSVP individual sin cuenta

Cada invitado puede acceder a su enlace individual para consultar los datos permitidos de su invitación y confirmar o declinar. El endpoint público usa una capability individual y devuelve una lista cerrada de campos; no expone el listado general de invitados, teléfonos, dietas, códigos QR, presupuesto ni auditoría.

La aplicación solo informa que la respuesta quedó registrada después de recibir una confirmación exitosa del backend. Un error, timeout o corte de conexión no se presenta como una confirmación completada.

### Plano de mesas y Kiosk live

El plano actual trabaja con mesas predefinidas (M1/M2/M3), muestra ocupación y capacidad, y valida las asignaciones antes de persistirlas. La interfaz utiliza selección de mesa e invitado; todavía no es un editor libre de salón con drag-and-drop.

El Kiosk live requiere una sesión y un rol autorizado. Owner y manager pueden realizar confirmaciones; staff tiene acceso de lectura. Los invitados sin cuenta no obtienen acceso al listado completo del evento.

## Arquitectura

<p align="center">
  <img src="assets/architecture.svg" width="100%" alt="Diagrama de arquitectura de EventOps: aplicación, base local, sincronización, Supabase y API" />
</p>

Los componentes principales son:

- **Aplicación:** React Native, Expo Router y `LiveProvider`.
- **Persistencia local:** WatermelonDB; SQLite en Android nativo. La implementación web usa su adaptador correspondiente y no debe tratarse como almacenamiento cifrado equivalente al build nativo.
- **Sincronización:** coordinación de conectividad, cursor, lotes, reintentos, outbox y resolución LWW.
- **Backend de datos:** Supabase Auth, PostgreSQL, RLS y funciones RPC.
- **API independiente:** Express con validación de sesión/JWT para las rutas de servidor e integraciones.

La API de Express y el motor de sincronización cumplen funciones distintas: la primera atiende endpoints de servidor; el segundo intercambia cambios entre la base local y Supabase.

## Cómo funciona el modo offline

<p align="center">
  <img src="assets/offline-sync.svg" width="100%" alt="Flujo de edición local, espera offline y sincronización al recuperar conectividad" />
</p>

1. La persona crea o modifica un registro y el cambio se persiste en la base local.
2. Si no hay red, la operación queda pendiente en la cola local. La interfaz no debe presentarla como confirmada por el servidor.
3. Al recuperar conectividad, NetInfo informa el cambio de estado y el motor reanuda el envío y la descarga de novedades.
4. Los reintentos agotados se conservan en cuarentena para evitar descartar silenciosamente una operación.

La estrategia de conflictos implementada es **Last-Write-Wins (LWW)**, apoyada en los campos de actualización y marcas de tiempo del servidor. Las bajas se representan mediante tombstones para que puedan propagarse durante la sincronización.

La cobertura automatizada valida lógica y componentes de sincronización. La aceptación final del comportamiento en un teléfono Android real —incluidos reinicios, modo avión y reconexión— continúa pendiente.

## Tecnologías

| Capa | Tecnología |
|---|---|
| Aplicación móvil | React Native, Expo SDK 50, Expo Router y TypeScript |
| Estado y persistencia | LiveProvider, WatermelonDB y SQLite en Android |
| Conectividad | React Native NetInfo |
| Backend de datos | Supabase Auth, PostgreSQL, RLS y RPC |
| API | Node.js 22 y Express |
| Cifrado local | AES-256-GCM y Expo SecureStore en builds nativos |
| Pruebas | Jest, PGlite y PostgreSQL |
| Infraestructura | Docker y GitHub Actions |
| Builds móviles | Expo Application Services (EAS) |

## Ejecutar una demo local

### Requisitos

- Node.js 22.
- npm.
- Git.

### Instalación en Windows PowerShell

Cloná el repositorio y seleccioná la rama candidata:

```powershell
git clone https://github.com/rechimonth/eventops.git
cd eventops
git fetch origin release/eventops-2026-12-23
git switch --track origin/release/eventops-2026-12-23

npm ci --no-audit --no-fund --legacy-peer-deps
```

Iniciá la aplicación con datos de demostración:

```powershell
$env:EXPO_PUBLIC_USE_MOCKS = "true"
npx expo start
```

El modo mock permite recorrer la experiencia sin configurar Supabase ni credenciales de servicios externos. Los datos de demostración no representan información persistida en un entorno productivo. En Expo Go, el almacenamiento de demo puede ser volátil: no lo uses para datos personales o reales de un evento.

Para detener Expo, usá `Ctrl + C`.

## Configurar staging y Android

El perfil `staging` de `eas.json` genera un APK de distribución interna y fija `EXPO_PUBLIC_USE_MOCKS=false`. Usa las variables configuradas en el entorno EAS `preview`.

### Variables necesarias

Configurar en Expo → Project → Environment variables → `preview`:

| Variable | Uso |
|---|---|
| `EXPO_PUBLIC_SUPABASE_URL` | URL HTTPS del proyecto Supabase de staging. |
| `EXPO_PUBLIC_SUPABASE_ANON_KEY` | Clave pública/anon correspondiente a ese proyecto. |
| `EXPO_PUBLIC_USE_MOCKS` | Debe ser `false` para staging live. |
| `EXPO_PUBLIC_BACKEND_URL` | URL HTTPS del backend de staging. |
| `EXPO_PUBLIC_RSVP_BASE_URL` | URL HTTPS de la aplicación web que sirve `/rsvp/:slug`. |

En GitHub Actions también se requieren la variable `EAS_PROJECT_ID` y el secret `EXPO_TOKEN`. El UUID debe corresponder al proyecto EAS real; no se debe inventar ni copiar de otro proyecto.

**Nunca** incluir `service_role`, secretos de backend, tokens privados o claves privilegiadas bajo el prefijo `EXPO_PUBLIC_`.

### Validar configuración y generar el APK

Desde la rama candidata:

```powershell
npm run preflight:staging
npm run test:staging-preflight

$env:EAS_PROJECT_ID = "UUID-REAL-DEL-PROYECTO-EAS"
$secureToken = Read-Host "Expo access token" -AsSecureString
$env:EXPO_TOKEN = (New-Object System.Net.NetworkCredential("", $secureToken)).Password

npx eas-cli@28.5.0 project:info
npx eas-cli@28.5.0 build --platform android --profile staging --non-interactive --wait
```

El preflight estático valida la configuración del perfil; no demuestra que existan credenciales remotas válidas. La comprobación live se ejecuta dentro del workflow staging con las variables reales del entorno EAS.

El workflow manual **EventOps staging** realiza preflight, valida que el proyecto Supabase de staging sea distinto del de producción, ejecuta un dry-run de migraciones y genera el APK. La opción para aplicar migraciones requiere activación explícita; por defecto no las aplica. Mientras el workflow exista solo en esta rama y el PR siga sin fusionarse, puede generarse el APK desde el checkout de la candidata usando EAS CLI.

### Validación física pendiente

La compilación del APK no equivale a una prueba en un teléfono. La instalación, recuperación de la clave local, persistencia tras reinicios, uso en modo avión y sincronización tras reconectar deben comprobarse en un Android físico.

Procedimiento paso a paso: [Validación física Android](docs/ANDROID_DEVICE_VALIDATION.md).

## Backend

El backend Express puede compilarse y ejecutarse sin iniciar Expo:

```bash
npm run build:server
npm run start:server
```

También existe una imagen Docker multi-stage:

```bash
docker build -t eventops-backend .
docker run --rm -p 8787:8787 --env-file .env eventops-backend
```

El archivo `.env` debe crearse localmente y mantenerse fuera de Git. El contenedor corre con Node.js 22 y un usuario no root.

### Health checks

| Endpoint | Propósito |
|---|---|
| `GET /health/live` | Comprueba que el proceso responde, sin depender de Supabase. |
| `GET /health/ready` | Comprueba la disponibilidad de Supabase mediante `backend_healthcheck()`; requiere la migración correspondiente. |

Cada request incorpora o genera `X-Request-Id`. Los logs estructurados evitan registrar cuerpos, query strings, IPs y credenciales. El rate limiting compartido utiliza PostgreSQL; si el servicio necesario no está disponible, la API falla de forma cerrada en vez de desactivar silenciosamente el límite.

### Mercado Pago

El webhook valida la firma y persiste las notificaciones de forma idempotente. El pago verificado todavía queda en estado `verified_unmapped`: no se concede una suscripción ni un entitlement hasta implementar y probar el vínculo entre producto, tenant y suscripción.

## Pruebas y calidad

Los workflows de GitHub Actions automatizan controles de lógica, RLS, conflictos, sincronización, TypeScript y compilación del backend.

Comandos disponibles en `package.json`:

| Comando | Qué valida |
|---|---|
| `npm run test:logic` | Pruebas de lógica y reglas de dominio. |
| `npm run test:rls` | Aislamiento por tenant y políticas RLS en el entorno de pruebas. |
| `npm run test:lww` | Resolución de conflictos Last-Write-Wins. |
| `npm run test:sync:pg` | Sincronización con dos usuarios en el entorno de prueba configurado. |
| `npm run test:sync:wm` | Repositorios y motor WatermelonDB. |
| `npm run test:rls:pg` | Validación RLS contra PostgreSQL real. |
| `npm run typecheck` | Verificación TypeScript. |
| `npm run build:server` | Compilación independiente del backend. |
| `npm run preflight:staging` | Validación estática de la configuración staging. |
| `npm run test:staging-preflight` | Casos de aceptación y rechazo del preflight. |

Para reproducir la instalación usada por CI:

```bash
npm ci --no-audit --no-fund --legacy-peer-deps
```

Un resultado verde en CI demuestra que pasaron los controles automatizados ejecutados por ese workflow. No demuestra por sí solo que el backend esté desplegado, que las credenciales reales estén configuradas ni que el APK funcione en hardware físico.

## Seguridad y protección de datos

<p align="center">
  <img src="assets/local-key-safety.svg" width="100%" alt="Diagrama de SecureStore, cifrado AES-GCM y bloqueo seguro ante pérdida o corrupción de la clave" />
</p>

### Cifrado local y clave

En builds nativos con la inicialización de cifrado disponible:

- La clave local se conserva mediante Expo SecureStore; en Android, el almacenamiento está respaldado por Android Keystore.
- Los payloads protegidos usan AES-256-GCM con contexto de autenticación (AAD).
- La cola offline y la cuarentena de operaciones de colaboradores se guardan cifradas cuando la clave está inicializada.
- Una clave ausente, incorrecta o un payload corrupto debe bloquear la cola. No debe interpretarse como una cola vacía, sobrescribirse ni enviarse al servidor.
- Los datos legacy en texto plano pueden leerse y se cifran en la siguiente escritura cuando la clave está disponible.

**Código de recuperación:** el owner puede exportar desde Mission Control un código de alta entropía que contiene la clave AES-256 local. Si una base/outbox cifrada sigue presente pero la clave de SecureStore falta o está corrupta, la pantalla de bloqueo permite importar el código. La app prueba primero que autentique un sobre AES-GCM local; solo después lo guarda en SecureStore. Un código incorrecto no reemplaza la clave ni modifica los datos. Consultá [Recuperación de clave local](docs/KEY_RECOVERY.md).

**Backup local:** EventOps ahora dispone de un flujo Android para exportar un archivo lógico `.eobak` cifrado con AES-256-GCM y restaurar SQLite/WatermelonDB, estados de sync, tombstones, cursor y colas/cachés del tenant. El archivo exige el mismo owner, código de recuperación y versión de schema. La importación no cambia Supabase. Guía: [Backup y restauración local](docs/LOCAL_BACKUP.md).

**Límites importantes:** el código es un secreto equivalente a la clave maestra local; debe guardarse fuera de la app en un gestor de contraseñas o soporte protegido. Quien lo obtenga junto con el backup puede descifrarlo. SecureStore no garantiza conservar sus valores después de desinstalar o borrar los datos de la aplicación. El backup lógico está limitado a 20 MiB de contenido y schema idéntico; no incluye tokens de autenticación, medios externos ni datos remotos. La matriz física en Android todavía debe completarse en un dispositivo real.

Expo Go, web y entornos de pruebas pueden no inicializar el cifrado nativo. El panel advierte cuando el almacenamiento no está cifrado; esos entornos no deben usarse para datos reales.

### Backend y acceso

- Supabase RLS aplica el aislamiento de datos por tenant.
- El endpoint público RSVP usa una lista permitida de campos y una función RPC restringida.
- Las claves privilegiadas permanecen exclusivamente en el backend.
- Los logs omiten datos personales, tokens y contenido de requests.
- Los límites de requests se comparten mediante PostgreSQL y fallan cerrados ante errores del servicio.

## Limitaciones conocidas

Las siguientes tareas no deben confundirse con funcionalidades terminadas:

- **Prueba en Android físico:** pendiente. La matriz de instalación, persistencia de SecureStore, modo avión y reconexión debe completarse en un dispositivo real.
- **Staging remoto:** las migraciones no se consideran aplicadas a Supabase hasta ejecutar y verificar el procedimiento en el proyecto de staging.
- **Backend cloud:** el contenedor se construye y prueba en CI, pero eso no significa que ya esté desplegado en un servicio cloud.
- **RSVP público:** el flujo está implementado en código; falta validarlo de punta a punta con el dominio web y el backend desplegados.
- **Mercado Pago:** los eventos verificados aún no habilitan suscripciones.
- **Plano de mesas:** sin mesas personalizadas, posiciones editables ni drag-and-drop libre.
- **Fotos y álbum:** la carga y moderación de imágenes no están terminadas.
- **WhatsApp:** no se envían mensajes ni se reciben respuestas automáticamente.
- **Cifrado web:** no debe asumirse una protección equivalente al almacenamiento nativo Android.

## Documentación

- [Validación de Android físico](docs/ANDROID_DEVICE_VALIDATION.md)
- [Exportación y recuperación de clave local](docs/KEY_RECOVERY.md)
- [Backup y restauración local](docs/LOCAL_BACKUP.md)
- [Pull request de integración — release candidate](https://github.com/rechimonth/eventops/pull/1)
- [Código fuente](https://github.com/rechimonth/eventops)
- [GitHub Actions](https://github.com/rechimonth/eventops/actions)
- [Expo SecureStore](https://docs.expo.dev/versions/latest/sdk/securestore/)

---

<p align="center">
  <strong>EventOps</strong><br />
  <sub>Construido para que la operación del evento no dependa de una conexión perfecta.</sub>
</p>
