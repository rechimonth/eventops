# AGENTS.md — EventOps

ERP de logística de eventos, offline-first. Repo exclusivo: `rechimonth/eventops`.
Este archivo es para cualquier agente que trabaje acá. Leelo antes de escribir código.

## PASO 0 OBLIGATORIO: recuperar la rama real (trampa repetida)

El clon arranca en `main`, que está **congelado** en `9687a8e`. Todo el trabajo vive en
`openhands/eventops-sync-hardening`. Si empezás desde `main` vas a reescribir hitos ya
entregados — ya pasó tres veces.

```bash
node scripts/preflight-branch.mjs        # 0 = seguro; 1 = NO escribas todavía
# si bloquea:
git fetch origin openhands/eventops-sync-hardening
git checkout -B openhands/eventops-sync-hardening FETCH_HEAD
```

Si ya escribiste algo sobre `main` por error, dejalo en una rama descartable aparte y
**no lo mezcles**: la rama real seguramente ya lo tiene.

## Flujo de trabajo

- Una ejecución = **un HITO principal**. Registralo en `PROGRESS.md` (qué, por qué,
  archivos, verificación ejecutada, límites honestos, pendientes).
- Commiteá en `openhands/eventops-sync-hardening`. Nunca en `main`, nunca `--force`.
- Antes de decir "listo", corré la verificación que corresponda (ver abajo) y pegá el
  resultado real. Sin salida, no está verificado.

## Verificación (fuente de verdad)

```bash
npm run test:logic      # suites puras (Jest)
npm run typecheck
npm run test:rls        # PGlite
npm run test:lww
npm run test:prune
npm run test:sync:wm    # WatermelonDB
# requieren PostgreSQL:
bash scripts/test-rls.sh   # o EVENTOPS_USE_EXTERNAL_PG=true + PGHOST/PGUSER
npm run test:sync:pg
```

## Reglas de datos y seguridad

- RLS: la raíz es `events.owner_id` (y membresías en `event_members`). Toda tabla hija
  se filtra por `event_id` propio. Probá siempre como rol `authenticated` con claims
  JWT, nunca como superusuario.
- `service_role` sólo en el servidor (`functions/`). Nunca en la app móvil.
- Borrado: **soft delete** (`is_deleted`). El cliente no hace DELETE físico.
- Migraciones: **no reescribas** una migración ya aplicada; agregá una nueva `00NN_*.sql`.
  Actualizá también la lista de replay de `supabase/tests/rls_isolation.mjs` y
  `scripts/test-rls.sh` cuando agregues una migración.
- Conflictos: Last-Write-Wins por `updated_at` + tombstones.

## Entorno

- `file_editor` crea archivos modo 600: aplicá SQL con `psql -f -` (stdin), no con `-f archivo`
  bajo `sudo -u postgres`.
- PostgreSQL local: `sudo pg_ctlcluster 17 main start`.
- No hay Supabase ni dispositivo en este sandbox: no afirmes verificación en staging ni
  comportamiento nativo (SecureStore, background fetch, cámara, Share, deep links).
