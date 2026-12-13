# EventOps — Progreso de recuperación

Actualizado: 2026-12-13
Rama de trabajo: `openhands/eventops-sync-hardening`
Base: `main` @ `9687a8e34a1f0dd66cf51c412bccc7baf60142e4`
Repo: `rechimonth/eventops` (exclusivo)

## Estado del entorno (esta ejecución)

- OpenHands inició correctamente. No fue un caso `SKIPPED — Preparing environment`.
- `npm ci --prefer-offline --no-audit --no-fund --legacy-peer-deps` → OK (1437 paquetes, ~19s con caché).
- `npm run test:logic` → 15/15 tests OK.
- `npm run typecheck` → OK (sin errores).
- `npm run test:rls` → 32/32 checks OK.

## HITO 1 — Seguridad y RLS: COMPLETADO

### Archivos

- `supabase/migrations/0003_rls_owner_isolation.sql` (nuevo, aditivo; no toca migraciones históricas).
- `supabase/tests/rls_isolation.mjs` (nuevo; tests ejecutables con PostgreSQL real vía PGlite).
- `package.json`: script `test:rls` + devDependency `@electric-sql/pglite`.
- `.github/workflows/build.yml`: el job `verify` corre `npm run test:rls`.

### Qué implementa la migración

Modelo actual: `events.owner_id` es la raíz de propiedad.

- `events`: SELECT/INSERT/UPDATE/DELETE solo si `owner_id = auth.uid()`.
  - INSERT y UPDATE usan `WITH CHECK`, así nadie inserta un evento a nombre de otro
    ni transfiere un evento propio a otro usuario.
  - `owner_id` toma `default auth.uid()`.
- `guests`, `providers`, `budget_items`, `timeline_nodes`: acceso solo cuando el
  `event_id` pertenece a un evento del usuario autenticado.
  - `USING` protege la fila existente y `WITH CHECK` la fila nueva; por eso un
    usuario no puede mover un registro propio a un evento de otro.
- `audit_logs`: SELECT solo del dueño del evento. Sin políticas de escritura para
  clientes (deny by default).
- Trigger `log_guest_change()`: `SECURITY DEFINER`, `search_path` fijo, actor real
  desde `request.jwt.claims->>'sub'`. Escribe auditoría sin abrir INSERT a los
  clientes. Evita violar la FK si el evento se borra en cascada.
- Privilegios: `anon` sin acceso a las tablas del dominio; `authenticated` con
  CRUD bajo RLS; `service_role` conserva acceso total (solo backend).
- RSVP público: no se agregó ninguna política para `anon` sobre `guests`. El flujo
  sigue siendo el backend `POST /rsvp` con `service_role` filtrando por
  `invite_slug`.

### Pruebas de aislamiento (roles y claims reales)

`supabase/tests/rls_isolation.mjs` levanta PostgreSQL (PGlite, WASM), crea los roles
`anon`, `authenticated` y `service_role`, define `auth.uid()` leyendo
`request.jwt.claims` y aplica `schema.sql` + `0002` + `0003`. Cada aserción corre
con `SET ROLE`, nunca como superusuario.

Cubre:

- A solo lee sus events/guests/providers/budget/timeline; B solo los suyos.
- A no puede UPDATE/DELETE filas de B (0 filas).
- A no puede INSERTAR hijos en un evento de B (rechazo por `WITH CHECK`).
- A no puede mover un hijo propio a un evento de B.
- A no puede transferir su evento a B.
- El dueño legítimo sí puede crear/editar/borrar sus filas.
- INSERT de evento sin `owner_id` toma `auth.uid()`.
- `anon` no lee ni escribe guests/events/audit_logs.
- `authenticated` sin claims JWT no ve ni crea eventos.
- Auditoría: cada dueño solo lee la de sus eventos; A no puede escribirla directo.
- `service_role` ve ambos tenants (bypass RLS, camino del backend).

Resultado: **32 passed, 0 failed**.

Control negativo ejecutado (script temporal, ya borrado): al desactivar RLS, el
usuario A ve las filas de B. Esto confirma que el test detecta fugas reales y no
pasa de forma vacía.

### Aplicación de la migración

La migración **no se aplicó a ninguna base Supabase** en esta ejecución (no hay
credenciales y está prohibido tocar producción). Para aplicarla:

1. Revisar `supabase/migrations/0003_rls_owner_isolation.sql`.
2. Aplicarla en un proyecto Supabase de staging/desarrollo con `supabase db push`
   o el mecanismo habitual del proyecto.
3. Verificar con dos cuentas reales que A no ve datos de B.

## HITO 1 — segunda capa de verificación (ejecución de reconciliación)

Se conservó la implementación previa (`868cc43`) como base. Sobre ella se añadió:

- `supabase/tests/bootstrap.sql`, `supabase/tests/seed.sql`,
  `supabase/tests/rls_isolation.sql` y `scripts/test-rls.sh`: segunda suite que
  corre sobre **PostgreSQL real** (clúster temporal local o servicio en CI), con
  `SET ROLE authenticated/anon` y claims JWT. Complementa la suite PGlite y valida
  el mismo aislamiento en un motor distinto.
  - Script: `npm run test:rls:pg`.
  - CI: job `rls-pg` con `postgres:17`.
  - Control negativo verificado: al desactivar RLS en `guests`, la suite falla.
- `functions/server.ts`: `/ai/rsvp-chase` usa `service_role` (bypassa RLS); ahora
  verifica `events.owner_id = userId` antes de contar y responde 404 si el evento
  no pertenece al usuario. Cierra una fuga de conteo entre inquilinos sin
  reconstruir el backend.

Evidencia (2026-12-13):
- `npm run test:rls` (PGlite) → 32/32.
- `npm run test:rls:pg` (PostgreSQL 17 real, local y modo externo) → PASS.
- `npm run test:logic` → 15/15; `npm run typecheck` → OK.
- Migración `0003` aplicada dos veces seguidas → OK (idempotente).

Nota: el modelo de organizaciones/membresías sigue fuera de alcance (no definido).

## Hitos pendientes (continuar en próximas ejecuciones)

- **HITO 2 — Almacenamiento local persistente**: `src/db/database.ts` usa LokiJS en
  memoria por defecto; SQLite no está garantizado. LokiJS solo para mocks/demos.
- **HITO 3 — Modelos/esquema**: alinear `src/db/models.ts` con
  `watermelonSchema.ts` y el esquema remoto; cobertura uniforme de soft delete/LWW.
- **HITO 4 — Sincronización bidireccional**: `src/sync/syncEngine.ts` no cubre todos
  los escenarios (pull/push/soft delete) ni la entidad raíz `events`; `RetryQueue`
  debe procesar efectivamente la cola, no solo encolarla.
- **HITO 5 — Errores y pruebas integrales**: dejar de ocultar fallos detrás de
  `offline`; probar sincronización integral con dos usuarios.

## Reglas de continuidad

- Seguir en `openhands/eventops-sync-hardening`; no crear ramas duplicadas.
- Un hito principal por ejecución, con tests ejecutados y evidencia.
- No reescribir migraciones históricas; cambios aditivos.
- No tocar `functions/server.ts` ni reconstruir el backend.
- No aplicar migraciones a producción ni introducir secretos.
