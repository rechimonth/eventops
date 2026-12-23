# Recuperación de la clave local — EventOps

## Alcance real

EventOps cifra determinadas columnas locales y los payloads de las colas offline con AES-256-GCM. La clave de 32 bytes se conserva en Expo SecureStore, respaldado por el almacenamiento seguro del sistema operativo.

Este procedimiento recupera **la clave para datos cifrados que ya estén presentes en el almacenamiento local restaurado**. No descarga una copia de la base de datos, no restaura archivos eliminados y no funciona como escrow en la nube.

Para recuperar datos después de cambiar de dispositivo tienen que existir las dos cosas:

1. Una copia intacta de la base/colas cifradas que se quiera recuperar.
2. El código de recuperación exportado previamente desde esa instalación.

Sin ambos elementos, el texto cifrado no se puede reconstruir.

## Exportar desde la instalación que todavía funciona

1. Abrir EventOps con un build nativo y entrar como owner del evento.
2. En Mission Control, ubicar **RESPALDO DE CLAVE LOCAL**.
3. Elegir **Mostrar código de recuperación**.
4. Guardar el código completo `eventops-recovery-v1:...` en un gestor de contraseñas confiable o en un soporte físico protegido.
5. Ocultarlo en la interfaz después de guardarlo.

El código contiene la clave AES-256 en formato hexadecimal. No es una contraseña que se pueda cambiar o volver a emitir desde el servidor. Cualquiera que lo obtenga y tenga acceso al ciphertext correspondiente puede descifrarlo.

**No** incluir el código en Git, tickets, capturas, logs, chats, correo sin protección ni variables `EXPO_PUBLIC_`. No se envía a Supabase ni a ningún servicio externo.

## Restaurar en un almacenamiento local que ya contiene ciphertext

La restauración puede ser necesaria después de restaurar un backup local compatible en un dispositivo nuevo, o cuando la clave en SecureStore está ausente/corrupta pero el ciphertext local permanece.

1. Preparar el dispositivo con un build nativo de EventOps.
2. Restaurar primero la copia de los datos locales cifrados mediante el procedimiento de backup que corresponda a ese entorno. **EventOps todavía no implementa una herramienta integrada para exportar/importar el archivo SQLite ni las colas.**
3. Abrir EventOps. Si encuentra ciphertext pero no puede leer la clave, bloquea el modo LIVE y muestra **RECUPERAR CLAVE LOCAL**.
4. Pegar el código guardado y seleccionar **Verificar y restaurar clave**.
5. La app inspecciona un sobre cifrado existente y prueba su autenticación AES-GCM con el código. Solo después de una verificación correcta guarda la clave en SecureStore.
6. Comprobar que la app vuelve a abrir los datos y que no aparece `enc1.*` en la interfaz. Revisar que las colas pendientes siguen presentes y pueden drenarse al recuperar conectividad.

La restauración no reemplaza una clave local que ya autentica el ciphertext presente. En cambio, si el SecureStore contiene una clave válida de otra instalación que no puede abrir los datos locales, el código importado puede sustituirla únicamente después de autenticar correctamente un sobre AES-GCM existente. Una clave importada incorrecta no se guarda. Si no se puede inspeccionar SQLite o las colas, la app permanece bloqueada: no genera una clave nueva a ciegas.

## Instalación nueva sin ciphertext

En una instalación limpia sin datos cifrados previos, EventOps inspecciona la base local y las colas. Si no encuentra ningún sobre cifrado, puede generar una nueva clave aleatoria de 32 bytes y guardarla en SecureStore.

Si la inspección falla, la creación de la clave se cancela. Esto evita interpretar un error de lectura como una base vacía.

## Qué pasa si se perdió el código

Si la clave original ya no está en SecureStore y no existe un código de recuperación válido, los datos cifrados AES-GCM no pueden abrirse con una clave nueva. El inicio de EventOps no debe sobrescribir las colas ni re-cifrar esos valores con una nueva clave.

Los datos que todavía existen en Supabase podrían volver a descargarse en una instalación limpia según los permisos y el estado del backend, pero eso no recupera cambios exclusivamente locales que nunca llegaron al servidor.

## Matriz de seguridad automatizada

El conjunto Jest incluye pruebas para:

- generar una clave solo si no hay ciphertext y la inspección local termina correctamente;
- bloquear la generación cuando hay ciphertext sin clave;
- bloquear ante una inspección fallida;
- exportar el código solo si el cifrado está activo;
- restaurar una clave que autentica un sobre AES-GCM existente;
- rechazar claves incorrectas sin escribir en SecureStore;
- no sustituir otra clave válida;
- reparar una entrada corrupta de SecureStore solo después de autenticar el ciphertext;
- mantener los blobs y colas sin cambios cuando la clave no puede verificarse.

Estas pruebas automatizadas no sustituyen la validación de SecureStore/Android Keystore en un dispositivo físico.

## Pendientes no cubiertos por este flujo

- Exportación e importación integrada de la base SQLite y de las colas.
- Copia de seguridad externa cifrada, con control de versiones e integridad.
- Prueba física en Android de creación, exportación, borrado/reinstalación controlada y restauración.
- Estrategia equivalente para web y escritorio.

Hasta completar esos puntos, no considerar la recuperación entre dispositivos un flujo completo de backup/restore.
