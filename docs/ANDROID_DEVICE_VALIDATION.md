# Validación física Android — EventOps staging

Este procedimiento valida SecureStore/Keystore, el cifrado de datos locales y el ciclo offline/online sobre un Android real. Ejecutarlo solo con una cuenta y un proyecto Supabase de staging. No usar información real de invitados ni producción.

## Estado previo

El CI comprueba TypeScript, lógica, sincronización, RLS y Docker, pero no equivale a arrancar la app en un teléfono. Esta guía debe completarse con resultados del dispositivo.

El perfil staging de eas.json crea un APK interno con EXPO_PUBLIC_USE_MOCKS=false y variables de Expo del entorno preview. El workflow manual EventOps staging está en esta rama; GitHub solo permite despacharlo desde la rama por defecto. Para mantener el PR Draft, se puede generar el APK directamente desde el checkout de esta rama con EAS CLI.

## 1. Preparar un APK de staging en Windows

Requisitos: Node.js 22, Git, Android Platform Tools (adb), acceso a un proyecto EAS real, permiso para construir ese proyecto y variables del entorno Expo preview.

Configurar en Expo → Project → Environment variables → preview:

- EXPO_PUBLIC_SUPABASE_URL: URL HTTPS del proyecto Supabase de staging.
- EXPO_PUBLIC_SUPABASE_ANON_KEY: clave pública/anon de ese mismo proyecto.
- EXPO_PUBLIC_BACKEND_URL: URL HTTPS del backend de staging.
- EXPO_PUBLIC_RSVP_BASE_URL: base HTTPS del sitio web de staging terminada en /rsvp.
- EXPO_PUBLIC_USE_MOCKS=false (el perfil staging también fija este valor).

No incluir service_role, tokens de backend, claves privadas ni secretos bajo EXPO_PUBLIC_.

En PowerShell, desde el checkout de release/eventops-2026-12-23:

~~~powershell
npm ci --no-audit --no-fund --legacy-peer-deps

# UUID real del proyecto EAS; no inventar uno.
$env:EAS_PROJECT_ID = "UUID-REAL-DEL-PROYECTO-EAS"

# Introducir el token sin guardarlo en el historial del shell.
$secureToken = Read-Host "Expo access token" -AsSecureString
$env:EXPO_TOKEN = (New-Object System.Net.NetworkCredential("", $secureToken)).Password

npx eas-cli@28.5.0 project:info
npx eas-cli@28.5.0 build --platform android --profile staging --non-interactive --wait
~~~

El comando de build no aplica migraciones a Supabase. Descargar el APK que devuelve EAS y guardarlo, por ejemplo, como .\eventops-staging.apk.

## 2. Instalar y registrar el estado inicial del teléfono

Activar Opciones de desarrollador → Depuración USB. Conectar el dispositivo y aceptar el diálogo RSA.

~~~powershell
adb devices -l
adb install -r .\eventops-staging.apk
adb shell monkey -p com.eventops.app 1
~~~

La lista de adb devices -l debe mostrar el teléfono como device, no unauthorized ni offline.

Abrir EventOps, iniciar sesión con una cuenta de staging y abrir el evento de prueba. Verificar que el modo Live carga datos y que no aparece MODO LIVE BLOQUEADO ni una advertencia de SecureStore no disponible.

Capturar logs de arranque (no compartir tokens ni datos personales):

~~~powershell
adb logcat -c
adb logcat -v time ReactNativeJS:V ReactNative:V AndroidRuntime:E "*:S"
~~~

El código usa FIELD_KEY_ID en SecureStore. En Android, SecureStore usa SharedPreferences cifradas con Android Keystore. No se debe imprimir ni copiar el valor de la clave.

## 3. Persistencia de la clave entre reinicios de proceso

Esta prueba valida la recuperación normal de la misma clave almacenada por Android; no es una recuperación después de perderla.

1. Con el teléfono online, crear un evento de prueba con un invitado cuyo nombre, teléfono o dieta sean datos sintéticos.
2. Esperar a que la app indique sincronización correcta.
3. Forzar el cierre del proceso sin desinstalar ni borrar datos:

~~~powershell
adb shell am force-stop com.eventops.app
adb shell monkey -p com.eventops.app 1
~~~

4. Volver a abrir el evento y comprobar que los campos sensibles se leen correctamente, no aparecen como enc1.* y no se muestra un error de autenticación de cifrado.
5. Repetir después de reiniciar Android.
6. Opcional: instalar una versión nueva encima con adb install -r .\eventops-staging.apk y confirmar que la clave y los datos locales siguen disponibles.

Resultado esperado: SecureStore devuelve la misma clave de 32 bytes; initFieldEncryption() la reutiliza y los datos cifrados antes del cierre se abren. No debe generarse una nueva clave ni requerirse volver a cargar los datos.

## 4. Ciclo offline → persistencia local → online

Usar datos sintéticos y una cuenta autorizada de staging.

1. Abrir un evento sincronizado y anotar un registro remoto de referencia (por ejemplo, un invitado).
2. Activar modo avión y confirmar que Wi-Fi/datos móviles quedan desconectados.
3. Crear un invitado de prueba o editar un registro existente. Comprobar que la UI lo refleja localmente y el estado global indica guardado local/offline, no sincronización exitosa.
4. Forzar cierre de la app y abrirla otra vez todavía sin conexión. Comprobar que el cambio sigue presente en WatermelonDB/SQLite.
5. Desactivar modo avión y recuperar conexión.
6. Mantener la app activa. El coordinador NetInfo debe iniciar el drenaje y el pull; el outbox de colaboradores también se drena al reconectar y en el ciclo periódico.
7. Verificar el registro desde otra sesión/dispositivo o desde el panel de staging. Confirmar que el cambio llegó una sola vez y que el semáforo vuelve a Sincronizado.

Resultado esperado: las escrituras locales sobreviven al cierre del proceso offline y se reflejan en staging cuando vuelve la red. No se deben crear duplicados.

## 5. Ciclo offline/online del outbox de colaboradores

Requiere dos cuentas de prueba: owner y colaborador. No quitar ni degradar el único acceso administrativo al proyecto.

1. En staging, iniciar sesión como owner y abrir el panel de colaboradores.
2. Con conexión activa, verificar que el owner puede cambiar un rol de prueba y que el colaborador ve el nuevo rol.
3. Volver a estado inicial; activar modo avión.
4. Cambiar el rol del colaborador desde el owner. La UI debe informar que el cambio quedó encolado y pendiente, no que ya lo aplicó el servidor.
5. Cerrar/abrir la app sin conexión y comprobar que el outbox sigue pendiente.
6. Recuperar la conexión sin cerrar la app. El sharedLoop debe drenar event_members tras el evento NetInfo. Confirmar el rol desde la segunda cuenta o desde Supabase staging.
7. Volver a abrir/recargar el panel del owner: el contador de operaciones pendientes debe quedar en cero y la cuarentena no debe tener una entrada nueva.

Repetir con una baja de un colaborador de prueba. El servidor debe reflejar la baja una sola vez. La operación no debe desaparecer si la conexión cae durante el envío.

## 6. Exportar y verificar el código de recuperación

Ejecutar esta prueba con una cuenta owner y un evento sintético. El código es un secreto de alta sensibilidad: no copiarlo a logs, tickets, chats ni capturas.

1. Con la app en estado LIVE y SecureStore inicializado, ir a Mission Control → **RESPALDO DE CLAVE LOCAL**.
2. Seleccionar **Mostrar código de recuperación**.
3. Guardarlo en un gestor de contraseñas o soporte offline protegido.
4. Ocultarlo de nuevo en la interfaz.
5. Confirmar que no aparece en AsyncStorage, logs de Android ni repositorio.

Resultado esperado: el código comienza con `eventops-recovery-v1:` y contiene 64 caracteres hexadecimales después del prefijo. No se transmite a Supabase ni a ningún servicio externo.

## 7. Restauración controlada y pruebas negativas

**No** borrar SecureStore, datos de aplicación ni desinstalar encima de la única copia que contenga datos necesarios. Para pruebas físicas de pérdida/corrupción de clave, usar un dispositivo, emulador o perfil desechable con datos sintéticos y copia recuperable.

### Restauración positiva

1. Preparar un perfil de prueba con ciphertext local conservado (SQLite/WatermelonDB y, cuando corresponda, colas AsyncStorage).
2. Eliminar únicamente la entrada de clave de ese perfil desechable o preparar una instalación donde la clave no esté disponible; no alterar la copia original.
3. Abrir la app. Si encuentra ciphertext y falta la clave, debe bloquear LIVE y mostrar **RECUPERAR CLAVE LOCAL**. No debe crear una clave nueva.
4. Introducir el código guardado en la prueba 6 y seleccionar **Verificar y restaurar clave**.
5. Comprobar que la app valida el sobre AES-GCM antes de guardar la clave en SecureStore y vuelve a abrir los campos sensibles.
6. Confirmar que outbox y cuarentena siguen disponibles; cuando corresponda, verificar el drenaje posterior contra Supabase staging.

### Restauración negativa

- Código alterado/incorrecto: debe rechazarse; SecureStore no debe cambiar.
- Clave SecureStore que autentica el ciphertext: no debe reemplazarse.
- Clave SecureStore válida de otra instalación que no autentica el ciphertext: solo puede sustituirse después de que el código importado autentique el sobre local con AES-GCM.
- Entrada SecureStore corrupta: solo se puede reparar con un código que autentique un sobre local real.
- Inspección de SQLite/colas fallida: debe bloquear la inicialización, no asumir que la instalación está vacía.
- Payload corrupto o sin contexto AAD conocido: debe mantenerse bloqueado; no borrar ni reescribir la cola.

Las pruebas automatizadas cubren clave ausente, clave incorrecta, blob corrupto, cuarentena bloqueada y validación del código de recuperación.

## 8. Backup lógico y restauración entre dispositivos

El flujo integrado está disponible desde **Backup / restauración local** en el dashboard. En Android nativo:

### Exportación

1. En el dispositivo de origen, abrir Mission Control y exportar el código desde **RESPALDO DE CLAVE LOCAL**.
2. Guardar el código fuera del dispositivo en un gestor de contraseñas o soporte protegido; el código no se incluye dentro del archivo.
3. Abrir **Backup / restauración local**, elegir una carpeta con el selector SAF y confirmar que el código ya está guardado.
4. Crear el archivo `.eobak`. Verificar que la UI informa el nombre y los contadores de filas, tombstones y colas/cachés.
5. Copiar el archivo a un segundo Android de prueba sin enviar el código junto con el archivo.

### Restauración en un dispositivo de prueba

1. Instalar un build nativo compatible de EventOps en un segundo perfil/dispositivo desechable e iniciar sesión con el mismo usuario owner.
2. Abrir la pantalla Backup / restauración local, seleccionar la carpeta y elegir el archivo `.eobak`.
3. Introducir el código de recuperación de origen y confirmar **Verificar y restaurar backup**.
4. Comprobar que los eventos, invitados, proveedores, presupuesto, cronograma, auditoría y tombstones se ven correctamente.
5. Verificar que los registros con cambios pendientes conservan `_status` y `_changed`, que el cursor de sincronización fue restaurado y que las colas offline pueden abrirse.
6. Recuperar conectividad y verificar que el pull/push continúa sin duplicados ni pérdida de operaciones.
7. Comprobar que el usuario/token de sesión del dispositivo de destino se mantuvo y que el backup no lo reemplazó.

**Pruebas negativas obligatorias:**
- Código incorrecto o archivo alterado: debe fallar antes de mutar SQLite, AsyncStorage o SecureStore.
- Usuario diferente o evento con otro `owner_id`: debe rechazarse.
- Versión de schema distinta: debe rechazarse sin adaptación implícita.
- Referencias huérfanas, tombstones inconsistentes, PII en claro o claves AsyncStorage no permitidas: debe rechazarse.
- Retry `upsert` para un registro ausente o ya eliminado, `soft-delete` sin tombstone correspondiente, retry para `audit_logs` o caché de miembros de un evento ausente: debe rechazarse antes de reemplazar el almacenamiento.
- Cambiar la fecha externa del contenedor sin modificar el documento autenticado: debe rechazarse por inconsistencia de metadata.
- Escritura fallida de SQLite o AsyncStorage: debe intentar revertir ambas capas y comunicar claramente si la reversión también falla.

La copia es lógica y local. No sube datos a Supabase, no incluye tokens de auth ni medios remotos y exige coincidencia exacta de schema. Los límites de tamaño son 20 MiB de contenido JSON y 30 MiB de contenedor.

## 9. Límites de recuperación

SecureStore usa Android Keystore. Expo indica que los valores de SecureStore no se conservan al desinstalar la app en Android. En consecuencia:

- El código de recuperación y el archivo `.eobak` deben conservarse **por separado**.
- La copia de seguridad permite recuperar SQLite/WatermelonDB y las colas/cachés incluidas, siempre que el archivo y el código sean válidos, el mismo owner esté autenticado y la versión de schema coincida.
- El backup no reemplaza un backup del servidor, no restaura archivos de medios externos y no puede contener datos remotos que nunca estuvieron sincronizados en el dispositivo.
- Si se pierde el código y ya no existe una clave válida en SecureStore, el contenido AES-GCM no se puede abrir con una clave nueva.
- El flujo integrado está en CI con LokiJS/WatermelonDB. La validación final con SQLite nativo, Android Keystore, Android SAF y una restauración real entre dos dispositivos sigue pendiente.

Referencia: https://docs.expo.dev/versions/latest/sdk/securestore/

## 10. Informe de ejecución

Completar con información no sensible:

| Prueba | Resultado | Evidencia |
|---|---|---|
| APK staging instalado | Pendiente | Modelo Android / versión |
| Live con SecureStore | Pendiente | Logs redactados |
| Reinicio de proceso conserva clave | Pendiente | Antes/después |
| Reinicio de Android conserva clave | Pendiente | Antes/después |
| Escritura offline persiste tras force-stop | Pendiente | Captura |
| Reconexión sincroniza WatermelonDB | Pendiente | Registro remoto |
| Outbox miembro drena sin reabrir panel | Pendiente | Cambio desde segunda cuenta |
| Baja offline llega una sola vez | Pendiente | Estado remoto |
| Clave perdida bloquea creación automática | Cubierto por CI | Clave ausente + ciphertext local |
| Código correcto restaura clave | Cubierto por CI; hardware pendiente | Sobre GCM autenticado |
| Código incorrecto no modifica SecureStore | Cubierto por CI; hardware pendiente | Entrada no escrita |
| Exportar backup lógico cifrado | Cubierto por CI; hardware pendiente | `.eobak` autenticado |
| Round-trip WatermelonDB/tombstones/cursor | Cubierto por CI con LokiJS; SQLite nativo pendiente | Conteos y filas |
| Retry upsert/soft-delete corresponde a filas/tombstones | Cubierto por CI; hardware pendiente | IDs y estados |
| Cachés de miembros limitadas a eventos exportados | Cubierto por CI; hardware pendiente | Event IDs de cache |
| Restauración real Android entre dispositivos | Pendiente | Dos dispositivos / build / evidencia |
| Sincronización posterior a la restauración | Pendiente | Estado remoto en staging |

No marcar esta matriz como aprobada hasta ejecutarla en un teléfono real y verificar los cambios en el proyecto Supabase de staging.
