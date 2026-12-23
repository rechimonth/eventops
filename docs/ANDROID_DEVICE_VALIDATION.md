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

## 6. Pruebas negativas de clave — solo en entorno desechable

No borrar SecureStore, datos de aplicación ni instalar/desinstalar encima de la única copia que contenga datos necesarios.

Las pruebas automatizadas de CI ya cubren una clave ausente, una clave equivocada, una cuarentena cifrada bloqueada y un blob corrupto. Si se desea repetirlas en hardware, hacerlo con un dispositivo o perfil de prueba desechable y datos sintéticos, no con la instalación de staging que se quiere conservar.

Criterios de fallo seguro:

- Una cola cifrada sin su clave original aparece como bloqueada/desconocida, nunca como una cola vacía.
- El outbox y su cuarentena no se sobrescriben.
- No se envían operaciones cuyo payload no pueda abrirse.
- El usuario recibe un estado explícito; no se presenta una escritura local como aplicada en el servidor.

## 7. Límite real de recuperación en Android

SecureStore usa Android Keystore. La documentación de Expo indica que los valores de SecureStore no se conservan al desinstalar la app en Android. En consecuencia:

- Reiniciar el proceso o Android, o actualizar instalando el APK sobre la app existente, son las pruebas válidas de persistencia de clave.
- Desinstalar, borrar datos de la app, restablecer el teléfono o migrar a otro dispositivo puede eliminar la clave local. El proyecto no implementa exportación/backup de esa clave ni recuperación criptográfica desde el ciphertext.
- Si se pierde la clave original, otra clave no puede descifrar el contenido AES-GCM. No probar una desinstalación como si fuera una recuperación soportada.

Referencia: https://docs.expo.dev/versions/latest/sdk/securestore/

## 8. Informe de ejecución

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
| Clave perdida falla cerrada | Cubierto por CI; hardware opcional | Solo entorno desechable |

No marcar esta matriz como aprobada hasta ejecutarla en un teléfono real y verificar los cambios en el proyecto Supabase de staging.
