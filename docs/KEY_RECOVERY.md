# Recuperación de la clave local — EventOps

## Alcance real

EventOps cifra determinadas columnas locales y los payloads de las colas offline con AES-256-GCM. La clave de 32 bytes se conserva en Expo SecureStore, respaldado por el almacenamiento seguro del sistema operativo.

EventOps ofrece dos piezas complementarias:

- El código de recuperación permite validar y reinstalar la clave AES-256.
- El backup lógico `.eobak` conserva WatermelonDB/SQLite, estados de sincronización, tombstones, cursor y colas/cachés allowlist del tenant, cifrados con esa clave.

Para migrar a otro Android se necesitan ambos elementos: archivo íntegro y código de recuperación. No hay escrow en la nube ni recuperación posible si se pierden ambos. El backup es local; no descarga ni restaura datos remotos, medios externos o tokens de sesión.

## Exportar desde la instalación que todavía funciona

1. Abrir EventOps con un build nativo y entrar como owner del evento.
2. En Mission Control, ubicar **RESPALDO DE CLAVE LOCAL**.
3. Elegir **Mostrar código de recuperación**.
4. Guardar el código completo `eventops-recovery-v1:...` en un gestor de contraseñas confiable o en un soporte físico protegido.
5. Ocultarlo en la interfaz después de guardarlo.

El código contiene la clave AES-256 en formato hexadecimal. No es una contraseña que se pueda cambiar o volver a emitir desde el servidor. Cualquiera que lo obtenga y tenga acceso al ciphertext correspondiente puede descifrarlo.

**No** incluir el código en Git, tickets, capturas, logs, chats, correo sin protección ni variables `EXPO_PUBLIC_`. No se envía a Supabase ni a ningún servicio externo.

## Restaurar un backup en otro Android

La vía recomendada para migrar entre dispositivos es el backup lógico integrado, disponible desde **Backup / restauración local** del dashboard.

1. En el dispositivo de origen, exportar el código desde **RESPALDO DE CLAVE LOCAL** y guardarlo en un gestor de contraseñas o soporte físico protegido.
2. Desde **Backup / restauración local**, elegir una carpeta con el selector de Android y crear el archivo `.eobak`.
3. Transferir el archivo al segundo dispositivo por un medio privado y conservarlo sin modificar.
4. Instalar un build nativo compatible de EventOps en el segundo dispositivo e iniciar sesión con el mismo owner que creó el backup.
5. Abrir **Backup / restauración local**, seleccionar el archivo e introducir el código de recuperación.
6. Confirmar **Verificar y restaurar backup**. Antes de sustituir datos, la app autentica AES-GCM y comprueba usuario, versión de schema, referencias, estados, tombstones, contadores, PII cifrada y allowlist de AsyncStorage.
7. Tras la restauración, comprobar los eventos, invitados y operaciones offline; después recuperar conectividad y verificar la sincronización posterior.

La restauración pausa sincronización y escritores de colas, sustituye SQLite y AsyncStorage bajo una operación exclusiva y guarda la clave en SecureStore solo después de autenticar el código contra el sobre del backup. Si una escritura falla, intenta revertir SQLite y AsyncStorage.

### Recuperación de una clave con ciphertext ya presente

El código también se puede utilizar cuando una copia compatible de SQLite/colas ya se restauró por otro medio, o cuando SecureStore perdió/corrompió la clave pero el ciphertext sigue presente:

1. Abrir EventOps. Si encuentra ciphertext y la clave no puede abrirlo, bloquea LIVE en estado `recovery_required`.
2. Introducir el código guardado en **RECUPERAR CLAVE LOCAL**.
3. La app inspecciona un sobre cifrado existente y prueba AES-GCM antes de escribir SecureStore.
4. Verificar que los campos se abren y que las colas se mantienen disponibles.

La restauración no reemplaza una clave local que ya autentica los datos presentes. Si el dispositivo tiene una clave válida de otra instalación que no abre esos datos, solo puede sustituirse después de que el código importado autentique un sobre existente. Los códigos incorrectos nunca se guardan.

[Guía detallada de backup y restauración](LOCAL_BACKUP.md).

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

- Validación física en Android de SAF, SQLite nativo y Android Keystore con dos dispositivos/builds reales.
- Simular escritura fallida/rollback en SQLite y AsyncStorage en un build Android nativo.
- Prueba de volumen cerca del límite de 20 MiB y experiencia de usuario para backups grandes.
- Soporte de migración entre versiones de schema; actualmente exige coincidencia exacta.
- Copia de seguridad de medios externos y estrategia equivalente para web/escritorio.

Las pruebas automatizadas y el formato lógico están implementados, pero no declarar el flujo aprobado en producción hasta completar la matriz física Android.
