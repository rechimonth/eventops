import {
  classifySyncError,
  isRetriable,
  statusForFailure,
} from '../src/sync/syncErrors';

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

  test('statusForFailure traduce a estados de UI', () => {
    expect(statusForFailure(classifySyncError(new TypeError('Failed to fetch')))).toBe('offline');
    expect(statusForFailure(classifySyncError({ status: 401 }))).toBe('auth');
    expect(statusForFailure(classifySyncError({ code: '42501' }))).toBe('forbidden');
    expect(statusForFailure(classifySyncError({ code: '42P01' }))).toBe('schema');
    expect(statusForFailure(classifySyncError({ code: '23505' }))).toBe('error');
    expect(statusForFailure(classifySyncError({ status: 500 }))).toBe('error');
  });
});
