import { PROVIDER_FLOW, nextProviderStatus } from '../src/logistics/dispatch';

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

  test('un estado desconocido vuelve al primer estado', () => {
    expect(nextProviderStatus('inexistente')).toBe(PROVIDER_FLOW[0]);
  });

  test('el flujo no tiene duplicados', () => {
    expect(new Set(PROVIDER_FLOW).size).toBe(PROVIDER_FLOW.length);
  });
});
