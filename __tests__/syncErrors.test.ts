import {
  classifySyncError,
  isRetriable,
  statusForFailure,
} from '../src/sync/syncErrors';
import { FieldCryptoError } from '../src/db/fieldCrypto';

describe('clasificación de errores de sync (HITO 5)', () => {
  test('red caída (fetch de React Native) => offline y reintentable', () => {
    const failure = classifySyncError(new TypeError('Network request failed'));
    expect(failure).toMatchObject({ kind: 'offline', retriable: true });
  });

  test('timeout/abort => offline', () => {
    expect(classifySyncError(new Error('request timeout')).kind).toBe('offline');
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    expect(classifySyncError(abort).kind).toBe('offline');
  });

  test('401/JWT vencido => auth (el refresh puede resolverlo)', () => {
    expect(classifySyncError({ status: 401, message: 'Unauthorized' })).toMatchObject({
      kind: 'auth',
      status: 401,
      retriable: true,
    });
    expect(classifySyncError({ code: 'PGRST301', message: 'JWT expired' }).kind).toBe('auth');
  });

  test('403 y violación de RLS => forbidden, NO reintentable', () => {
    expect(classifySyncError({ status: 403, message: 'Forbidden' })).toMatchObject({
      kind: 'forbidden',
      retriable: false,
    });
    const rls = classifySyncError({
      code: '42501',
      message: 'new row violates row-level security policy for table "guests"',
    });
    expect(rls).toMatchObject({ kind: 'forbidden', code: '42501', retriable: false });
    expect(isRetriable(rls)).toBe(false);
  });

  test('tabla/columna ausente => schema, NO reintentable', () => {
    expect(classifySyncError({ code: '42P01', message: 'relation "events" does not exist' }).kind).toBe(
      'schema',
    );
    expect(
      classifySyncError({ code: 'PGRST204', message: "Could not find the 'x' column in the schema cache" })
        .kind,
    ).toBe('schema');
  });

  test('constraints: unique/check no se reintentan, FK sí (orden de push)', () => {
    expect(classifySyncError({ code: '23505', message: 'duplicate key' })).toMatchObject({
      kind: 'conflict',
      retriable: false,
    });
    expect(classifySyncError({ code: '23503', message: 'foreign key violation' })).toMatchObject({
      kind: 'conflict',
      retriable: true,
    });
  });

  test('HITO 103: un valor que el servidor rechaza no se reintenta', () => {
    // NOT NULL: el esquema remoto exige una columna que el push no mandó.
    expect(
      classifySyncError({ code: '23502', message: 'null value in column "full_name" violates not-null' }),
    ).toMatchObject({ kind: 'conflict', retriable: false, code: '23502' });
    // Clase 22 = data exception: el valor en sí no entra en el servidor.
    for (const code of ['22001', '22003', '22P02', '22007', '22008', '22023']) {
      expect(classifySyncError({ code, message: 'bad value' })).toMatchObject({
        kind: 'conflict',
        retriable: false,
      });
    }
    // La FK sigue reintentándose: depende del orden del push, no del valor.
    expect(classifySyncError({ code: '23503' }).retriable).toBe(true);
    // Y la columna ausente sigue siendo `schema`, no `conflict`.
    expect(classifySyncError({ code: '42703' }).kind).toBe('schema');
    expect(statusForFailure(classifySyncError({ code: '22003' }))).toBe('error');
  });

  test('5xx => server reintentable; desconocido => unknown reintentable', () => {
    expect(classifySyncError({ status: 503, message: 'unavailable' })).toMatchObject({
      kind: 'server',
      retriable: true,
    });
    expect(classifySyncError(new Error('boom'))).toMatchObject({
      kind: 'unknown',
      retriable: true,
    });
  });

  test('preserva mensaje/código y acepta strings', () => {
    const failure = classifySyncError({ code: '42501', message: 'denied', status: 403 });
    expect(failure.message).toBe('denied');
    expect(failure.code).toBe('42501');
    expect(classifySyncError('permission denied for table guests').kind).toBe('forbidden');
  });

  test('HITO 54: un dato cifrado ilegible es causa propia y no se reintenta', () => {
    const noKey = new FieldCryptoError('NO_KEY', 'hay datos cifrados pero no hay llave instalada');
    expect(classifySyncError(noKey)).toMatchObject({
      kind: 'crypto',
      retriable: false,
      code: 'NO_KEY',
    });
    expect(isRetriable(classifySyncError(noKey))).toBe(false);
    expect(statusForFailure(classifySyncError(noKey))).toBe('error');
    // El nombre de la clase basta aunque no haya código.
    const auth = Object.assign(new Error('tag mismatch'), { name: 'FieldCryptoError' });
    expect(classifySyncError(auth).kind).toBe('crypto');
  });

  test('statusForFailure traduce a estados de UI', () => {
    expect(statusForFailure(classifySyncError(new TypeError('Failed to fetch')))).toBe('offline');
    expect(statusForFailure(classifySyncError({ status: 401 }))).toBe('auth');
    expect(statusForFailure(classifySyncError({ code: '42501' }))).toBe('forbidden');
    expect(statusForFailure(classifySyncError({ code: '42P01' }))).toBe('schema');
    expect(statusForFailure(classifySyncError({ code: '23505' }))).toBe('error');
    expect(statusForFailure(classifySyncError({ status: 500 }))).toBe('error');
  });
});
