// HITO 111: el aviso de aislamiento local.
//
// `AuthProvider` niega la sesión cuando no puede purgar el inquilino anterior
// (HITO 44/109). Negarla en silencio deja al usuario en un login que nunca
// avanza y no explica nada, así que el aviso es parte del contrato, no adorno.
//
// Dos bloques:
//   1. comportamiento del constructor de aviso (puro);
//   2. cableado estático: el aviso existe en el módulo pero no se muestra si
//      `AuthProvider` deja de publicarlo o el login deja de leerlo. Eso no lo
//      nota ningún test de comportamiento, y es justo el fallo que este hito
//      corrige.

import { readFileSync } from 'fs';
import { join } from 'path';
import {
  buildTenantIsolationNotice,
  ISOLATION_NOTICE_MAX_LINES,
  ISOLATION_NOTICE_MAX_LINE_CHARS,
  ISOLATION_NOTICE_MAX_STEPS,
  ISOLATION_NOTICE_TITLE,
  type TenantIsolationNotice,
} from '../src/auth/tenantIsolationNotice';
import { TenantIsolationError } from '../src/db/localTenant';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

const ROOT = join(__dirname, '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

const text = (notice: TenantIsolationNotice) => [notice.title, ...notice.lines].join('\n');

/** Mismo `cause` que arma `wipeLocalTenantData` cuando algo no se pudo purgar. */
function isolationError(steps: string[], inner: unknown = new Error('fallo interno')) {
  return new TenantIsolationError(
    'La purga del inquilino anterior quedó incompleta',
    steps.map((step) => ({ step, error: inner })),
  );
}

describe('buildTenantIsolationNotice — qué ve el usuario', () => {
  test('siempre explica el cierre y cómo reintentar', () => {
    const notice = buildTenantIsolationNotice(new Error('x'));
    expect(notice.title).toBe(ISOLATION_NOTICE_TITLE);
    const message = text(notice);
    expect(message).toContain('no se abrió la sesión');
    expect(message).toContain('Reintentá el ingreso');
  });

  test('traduce los pasos fallidos a algo accionable', () => {
    const notice = buildTenantIsolationNotice(isolationError(['resetDatabase', 'allKeys']));
    const message = text(notice);
    expect(message).toContain('No se pudo borrar la base de datos local.');
    expect(message).toContain('No se pudo revisar el almacenamiento del dispositivo.');
  });

  test('varios removeItem fallidos se resumen en una sola línea', () => {
    const notice = buildTenantIsolationNotice(
      isolationError([
        'removeItem:@eventops/retry-queue',
        'removeItem:@eventops/sync-conflicts',
        'removeItem:@eventops/members-outbox',
      ]),
    );
    expect(notice.lines.filter((line) => line.includes('cola de envío'))).toHaveLength(1);
  });

  test('no repite el nombre crudo del paso (lleva claves internas)', () => {
    const notice = buildTenantIsolationNotice(
      isolationError(['removeItem:@eventops/members-cache/evt-123']),
    );
    const message = text(notice);
    expect(message).not.toContain('@eventops/');
    expect(message).not.toContain('evt-123');
    expect(message).not.toContain('removeItem');
  });

  test('un paso desconocido se omite en vez de mostrarse', () => {
    const notice = buildTenantIsolationNotice(isolationError(['paso-interno-nuevo']));
    expect(text(notice)).not.toContain('paso-interno-nuevo');
  });

  test('nunca repite el mensaje del error subyacente (puede llevar datos)', () => {
    const inner = new Error(
      'SQLITE_IOERR /home/user-9f3a/db.sqlite user-a@example.com Authorization: Bearer eyJhbGciOi',
    );
    const notice = buildTenantIsolationNotice(isolationError(['resetDatabase'], inner));
    const message = text(notice);
    expect(message).not.toContain('user-a@example.com');
    expect(message).not.toContain('Bearer');
    expect(message).not.toContain('user-9f3a');
    expect(message).not.toContain('SQLITE_IOERR');
  });

  test('un error ajeno tampoco se repite', () => {
    const notice = buildTenantIsolationNotice(new Error('token=abcd1234 para user-b@example.com'));
    const message = text(notice);
    expect(message).not.toContain('abcd1234');
    expect(message).not.toContain('example.com');
    expect(message).not.toContain('token=');
  });

  test.each([[null], [undefined], ['caída rara'], [42], [{ name: 'Error' }]])(
    'un valor lanzado que no es un error utilizable no rompe el aviso (%p)',
    (thrown) => {
      const notice = buildTenantIsolationNotice(thrown);
      expect(notice.title).toBe(ISOLATION_NOTICE_TITLE);
      expect(notice.lines.length).toBeGreaterThan(0);
      expect(text(notice)).not.toContain('caída rara');
    },
  );

  test('acota líneas, pasos y longitud aunque el error traiga muchos', () => {
    const steps = Array.from({ length: 50 }, (_, i) =>
      i % 2 === 0 ? `removeItem:@eventops/k${i}` : `desconocido-${i}`,
    );
    const notice = buildTenantIsolationNotice(isolationError(steps));
    expect(notice.lines.length).toBeLessThanOrEqual(ISOLATION_NOTICE_MAX_LINES);
    expect(notice.lines.filter((line) => line.includes('cola de envío'))).toHaveLength(1);
    for (const line of notice.lines) {
      expect(line.length).toBeLessThanOrEqual(ISOLATION_NOTICE_MAX_LINE_CHARS);
      expect(line.trim().length).toBeGreaterThan(0);
    }
  });

  test('enumera como máximo tres pasos distintos', () => {
    const notice = buildTenantIsolationNotice(
      isolationError(['removeItem:x', 'resetDatabase', 'allKeys', 'readLastUser', 'writeLastUser']),
    );
    expect(notice.lines.filter((line) => line.startsWith('No se pudo'))).toHaveLength(
      ISOLATION_NOTICE_MAX_STEPS,
    );
  });

  test('es puro: el mismo error da el mismo aviso', () => {
    const error = isolationError(['resetDatabase']);
    expect(buildTenantIsolationNotice(error)).toEqual(buildTenantIsolationNotice(error));
  });

  test('reconoce el error por nombre aunque venga de otra copia del módulo', () => {
    const foreign = Object.assign(new Error('cruzó el bundle'), {
      name: 'TenantIsolationError',
      cause: [{ step: 'resetDatabase', error: new Error('x') }],
    });
    expect(text(buildTenantIsolationNotice(foreign))).toContain(
      'No se pudo borrar la base de datos local.',
    );
  });
});

describe('cableado real — el aviso no puede quedar sin mostrar', () => {
  const provider = read('src/auth/AuthProvider.tsx');
  const login = read('app/(auth)/login.tsx');

  /** Camino de fallo cerrado: desde el `catch` hasta el `return` que no expone sesión. */
  function failClosedBranch(): string {
    const catchAt = provider.indexOf('catch (error)');
    expect(catchAt).toBeGreaterThan(-1);
    const rest = provider.slice(catchAt);
    return rest.slice(0, rest.indexOf('return;'));
  }

  test('el fallo cerrado de AuthProvider publica el aviso', () => {
    expect(failClosedBranch()).toContain(
      'setIsolationNotice(buildTenantIsolationNotice(error))',
    );
  });

  test('ese camino sigue sin exponer la sesión', () => {
    expect(failClosedBranch()).not.toContain('setSession(');
  });

  test('un aislamiento correcto limpia el aviso antes de exponer la sesión', () => {
    expect(provider).toContain('setIsolationNotice(null);\n      setSession(next ?? null);');
  });

  test('el login muestra el aviso y deja descartarlo', () => {
    expect(login).toContain('isolationNotice.lines.map');
    expect(login).toContain('dismissIsolationNotice');
    expect(login).toContain('isolationNotice.title');
  });
});
