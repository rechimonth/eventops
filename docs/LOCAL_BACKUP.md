# Backup y restauración local cifrada

## Qué resuelve

El archivo `.eobak` es un backup lógico y portátil de los datos locales de EventOps. No es una copia binaria de SQLite. Captura las filas crudas de WatermelonDB y el estado de las colas/cachés que permiten continuar trabajando offline.

El contenedor JSON declara el formato `EVENTOPS_LOCAL_BACKUP`, versión 1, y cifra el documento completo con AES-256-GCM. El AAD del documento es `eventops_local_backup.v1`. El cifrado usa la clave local AES-256 de EventOps que se protege en SecureStore. El archivo no contiene la clave ni tokens de sesión.

## Contenido incluido

### WatermelonDB / SQLite

- `events`
- `guests`
- `providers`
- `budget_items`
- `timeline_nodes`
- `audit_logs`

Para cada fila se preserva el registro crudo, incluidos `id`, `_status` (`created`, `updated`, `synced`), `_changed` y las columnas sincronizadas. También se exportan los tombstones completos con estado `deleted`, no solo sus IDs.

Se conserva el cursor de WatermelonDB `__watermelon_last_pulled_at` y la versión de esquema sincronizada `__watermelon_last_pulled_schema_version`. Esto evita convertir todas las filas pendientes en inserciones nuevas o reiniciar arbitrariamente la sincronización.

### AsyncStorage asociado al tenant

Se incluyen exclusivamente las claves allowlist de `src/db/localTenant.ts` y las cachés bajo su prefijo:

- retry queue y retry dead-letter;
- outbox de colaboradores activo y cuarentena;
- caché local de miembros por evento;
- invitación pendiente.

Al crear el backup, los payloads legacy de las colas se normalizan a sobres AES-GCM. La restauración vuelve a cifrar los payloads legacy usando la clave del archivo antes de escribirlos en AsyncStorage. Antes de cualquier reemplazo, EventOps autentica individualmente cada sobre de retry y cada snapshot del outbox con su AAD correspondiente, y valida la estructura de las operaciones y roles de colaboradores.

Cada retry debe apuntar a una fila de la misma tabla incluida en el snapshot: los `upsert` no pueden apuntar a tombstones, los `soft-delete` deben coincidir con un tombstone completo y las filas hijas deben referenciar un evento del mismo backup. `audit_logs` es pull-only y no se permite en las colas de escritura. Las cachés de miembros solo se incluyen si su ID de evento forma parte de las filas/tombstones exportadas; una caché de otro evento se excluye al crear y se rechaza al restaurar.

## Datos que se excluyen

- Tokens, refresh tokens y credenciales de autenticación.
- `@eventops/last-user-id`; la restauración no cambia la identidad activa del dispositivo.
- Datos remotos que no estén presentes en la copia local.
- Configuración de Supabase, secretos, variables de entorno, archivos de medios externos y contenido del almacenamiento remoto.
- El estado del background-fetch y otras claves globales que no pertenecen al tenant.

La restauración exige que el usuario autenticado sea exactamente el mismo `createdByUserId` del backup, y que todos los eventos incluidos pertenezcan a ese propietario. No permite importar datos de otro usuario o tenant.

## Requisitos y límites

- Build nativo de Android con WatermelonDB SQLite y Expo FileSystem/Storage Access Framework.
- Cifrado local habilitado y código de recuperación `eventops-recovery-v1:...` guardado fuera del dispositivo.
- El schema de WatermelonDB del backup debe coincidir exactamente con el schema de la aplicación que restaura.
- Tamaño máximo del contenido JSON descifrado: 20 MiB. El contenedor tiene un límite de 30 MiB.
- El archivo y el código de recuperación son dos elementos separados. Quien tenga ambos puede descifrar los datos; protégelos como material sensible.
- La función no sube el archivo, el código ni los datos a Supabase. Después de restaurar y reabrir la pantalla, la sincronización normal puede descargar cambios remotos posteriores al cursor o enviar cambios locales pendientes.

Este flujo no reemplaza un backup remoto de Supabase, una exportación de medios ni una estrategia de recuperación del lado del servidor.

## Crear un backup en Android

1. Iniciá sesión con la cuenta owner del evento.
2. Desde el dashboard, abrí **Backup / restauración local**.
3. Antes de crear la copia, exportá el código de recuperación desde **RESPALDO DE CLAVE LOCAL** en el dashboard (o confirmá que ya lo guardaste).
4. Guardá el código en un gestor de contraseñas o soporte físico protegido. No lo guardes en el mismo archivo, carpeta sin protección, chat o captura.
5. En la pantalla de backup, elegí una carpeta a través del selector de almacenamiento Android.
6. Seleccioná **Crear backup cifrado** y esperá la confirmación con el nombre del archivo y los contadores.

Si una fila sensible sigue en texto plano o una cola está dañada, la creación falla antes de escribir un backup que pueda omitir datos.

## Restaurar en otro Android

1. Instalá un build nativo compatible de EventOps.
2. Iniciá sesión con la misma cuenta owner que creó el backup.
3. Abrí **Backup / restauración local** desde el dashboard. Esta pantalla también está disponible cuando la base local requiere recuperación.
4. Seleccioná la carpeta en la que guardaste el archivo `.eobak` y elegilo.
5. Introducí el código de recuperación correspondiente al archivo.
6. Confirmá **Verificar y restaurar backup**.

Antes de modificar los datos, EventOps autentica el AES-GCM, verifica el usuario, compara la versión de schema, valida referencias, estados de sincronización, tombstones, contadores y allowlist de AsyncStorage. Si falla alguna comprobación, no reemplaza la base local.

Durante backup y restauración se pausa la sincronización interactiva y headless. Un único gate de mantenimiento espera a que terminen las mutaciones locales activas y después bloquea nuevas operaciones completas de WatermelonDB (incluidas sus lecturas previas a la escritura), las cuatro colas offline, la caché de miembros y la invitación pendiente. El sellado legacy de inicio y la recuperación manual de clave usan el mismo gate. Así el snapshot no mezcla filas de momentos distintos ni permite que un modelo leído antes de restaurar vuelva a escribirse sobre la base nueva.

La restauración captura una copia del estado local actual e intenta revertir SQLite y AsyncStorage si una operación devuelve un error. **No existe una transacción atómica común entre SQLite, AsyncStorage y SecureStore:** un cierre forzado o pérdida de energía en medio de la operación puede interrumpir la reversión. Conservá el archivo y el código originales hasta abrir la app y verificar los datos; si la app se interrumpe durante la restauración, repetí el procedimiento desde el backup externo. Si también falla la reversión automática, no sigas usando la app hasta recuperar el almacenamiento.

Una vez importada la clave, el sincronizador se reanuda. Supabase no se sobrescribe como parte de la importación.

## Validación previa a producción

El CI automatiza:
- validación de formato, firma, algoritmo y autenticación AES-GCM;
- rechazo de códigos incorrectos y archivos alterados;
- rechazo de otros usuarios y versiones de schema incompatibles;
- detección de datos sensibles sin cifrar, claves AsyncStorage fuera de allowlist, IDs duplicados y referencias huérfanas;
- consistencia retry `upsert`/`soft-delete` con filas y tombstones, exclusión de `audit_logs` y límites de caché por evento;
- preservación de estados `created/updated/synced`, tombstones completos, cursores y colas;
- bloqueo de los escritores mientras backup/restauración tiene exclusividad;
- prueba WatermelonDB de captura y reemplazo lógico con LokiJS.

**Pendiente de validación física:** todavía se debe ejecutar una prueba completa en un dispositivo Android real con un build EAS nativo, incluyendo copia en almacenamiento compartido, reinstalación en un segundo dispositivo, importación, apertura de campos sensibles y sincronización posterior. Las pruebas LokiJS/CI no sustituyen esa validación con SQLite nativo y Android Keystore.

## Versión del formato

La versión actual es 1. Una app con otra versión de schema rechaza el archivo de forma segura; no se intenta adaptar o descartar columnas automáticamente.
