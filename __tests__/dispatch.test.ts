import {
  PROVIDER_FLOW,
  TERMINAL_PROVIDER_STATUSES,
  checkInKind,
  isTerminalProviderStatus,
  nextProviderStatus,
} from '../src/logistics/dispatch';

describe('dispatch: flujo de proveedores', () => {
  test('avanza por todo el flujo en orden', () => {
    let status: string = PROVIDER_FLOW[0];
    const visited: string[] = [status];
    for (let i = 0; i < PROVIDER_FLOW.length + 2; i++) {
      status = nextProviderStatus(status);
      visited.push(status);
    }
    expect(visited.slice(0, PROVIDER_FLOW.length)).toEqual([...PROVIDER_FLOW]);
    // Terminal: se queda en 'done' aunque se avance de más.
    expect(visited.slice(PROVIDER_FLOW.length)).toEqual(['done', 'done', 'done']);
  });

  test('un estado desconocido se deja igual (nunca resucita a pending)', () => {
    expect(nextProviderStatus('inexistente')).toBe('inexistente');
    expect(checkInKind('inexistente')).toBe('unknown');
  });

  test('late y cancelled no se avanzan ni se reinician', () => {
    for (const terminal of TERMINAL_PROVIDER_STATUSES) {
      expect(isTerminalProviderStatus(terminal)).toBe(true);
      expect(nextProviderStatus(terminal)).toBe(terminal);
      expect(checkInKind(terminal)).toBe('terminal');
    }
    // El bug original: 'cancelled' volvía a 'pending' y resucitaba el despacho.
    expect(nextProviderStatus('cancelled')).not.toBe(PROVIDER_FLOW[0]);
  });

  test('done es terminal dentro del flujo', () => {
    expect(checkInKind('done')).toBe('done');
    expect(nextProviderStatus('done')).toBe('done');
  });

  test('checkInKind distingue avance, done, terminal y desconocido', () => {
    expect(checkInKind('pending')).toBe('advance');
    expect(checkInKind('load_out')).toBe('advance');
    expect(checkInKind('done')).toBe('done');
    expect(checkInKind('late')).toBe('terminal');
    expect(checkInKind('cancelled')).toBe('terminal');
    expect(checkInKind('')).toBe('unknown');
  });

  test('el flujo no tiene duplicados', () => {
    expect(new Set(PROVIDER_FLOW).size).toBe(PROVIDER_FLOW.length);
  });
});
