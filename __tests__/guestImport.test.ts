import {
  MAX_IMPORT_ROWS,
  detectDelimiter,
  formatGuestImportSummary,
  normalizeGuestName,
  parseGuestCsv,
  phoneDigits,
  sameGuest,
} from '../src/guests/guestCsv';

// HITO 92: parser puro de la carga masiva. Estos casos fijan el contrato que ve
// la UI (qué se importa y qué se descarta) sin tocar WatermelonDB ni la red.

test('CSV con encabezado en español mapea las cuatro columnas', () => {
  const plan = parseGuestCsv('Nombre,Teléfono,Dieta,Mesa\nAna Pérez,+54 9 11 5555-1234,vegetariana,M1');
  expect(plan.hasHeader).toBe(true);
  expect(plan.total).toBe(1);
  expect(plan.rows).toEqual([
    { fullName: 'Ana Pérez', phone: '+54 9 11 5555-1234', dietary: 'vegetariana', tableId: 'M1' },
  ]);
  expect(plan.issues).toEqual([]);
});

test('detecta el punto y coma de Excel en español', () => {
  const text = 'Nombre;Telefono;Mesa\nAna;1155551234;M2';
  expect(detectDelimiter(text)).toBe(';');
  const plan = parseGuestCsv(text);
  expect(plan.rows[0]).toEqual({ fullName: 'Ana', phone: '1155551234', tableId: 'M2' });
});

test('detecta tabulaciones al pegar desde una planilla', () => {
  const text = 'Nombre\tTeléfono\nAna\t1155551234\nLuis\t1155559999';
  expect(detectDelimiter(text)).toBe('\t');
  expect(parseGuestCsv(text).rows).toHaveLength(2);
});

test('respeta separadores y comillas dobles dentro de un campo entrecomillado', () => {
  const text = 'Nombre,Notas\n"Pérez, Ana","dice ""sin gluten"""';
  const plan = parseGuestCsv(text);
  expect(plan.rows).toEqual([{ fullName: 'Pérez, Ana' }]);
});

test('un salto de línea dentro de comillas no parte la fila y conserva las líneas', () => {
  const text = 'Nombre,Telefono\n"Ana\nPérez",123456\nLuis,789012';
  const plan = parseGuestCsv(text);
  expect(plan.rows).toEqual([
    { fullName: 'Ana Pérez', phone: '123456' },
    { fullName: 'Luis', phone: '789012' },
  ]);
});

test('ignora BOM y CRLF', () => {
  const text = '\uFEFFNombre,Teléfono\r\nAna,1155551234\r\n';
  const plan = parseGuestCsv(text);
  expect(plan.hasHeader).toBe(true);
  expect(plan.rows).toEqual([{ fullName: 'Ana', phone: '1155551234' }]);
});

test('acepta encabezados con mayúsculas, acentos y alias', () => {
  const text = 'FULL_NAME;CELULAR;RESTRICCIÓN;MESA ID\nAna;1155551234;celíaca;M3';
  const plan = parseGuestCsv(text);
  expect(plan.rows).toEqual([
    { fullName: 'Ana', phone: '1155551234', dietary: 'celíaca', tableId: 'M3' },
  ]);
});

test('sin encabezado asigna por posición: nombre, teléfono, dieta, mesa', () => {
  const plan = parseGuestCsv('Ana,1155551234,vegetariana,M1\nLuis');
  expect(plan.hasHeader).toBe(false);
  expect(plan.rows).toEqual([
    { fullName: 'Ana', phone: '1155551234', dietary: 'vegetariana', tableId: 'M1' },
    { fullName: 'Luis' },
  ]);
});

test('una fila sin nombre se descarta con su número de línea', () => {
  const plan = parseGuestCsv('Nombre,Telefono\n,1155551234\nAna,1155559999');
  expect(plan.rows).toEqual([{ fullName: 'Ana', phone: '1155559999' }]);
  expect(plan.issues).toEqual([{ line: 2, code: 'missing_name' }]);
});

test('deduplica el mismo invitado con distinto formato de teléfono', () => {
  const plan = parseGuestCsv(
    'Nombre,Telefono\nAna Pérez,+54 9 11 5555-1234\nANA  PEREZ,5491155551234',
  );
  expect(plan.rows).toHaveLength(1);
  expect(plan.issues).toHaveLength(1);
  expect(plan.issues[0]).toMatchObject({ line: 3, code: 'duplicate' });
});

test('dos homónimos con teléfonos distintos son dos invitados', () => {
  const plan = parseGuestCsv('Nombre,Telefono\nJuan Pérez,1155551111\nJuan Pérez,1155552222');
  expect(plan.rows).toHaveLength(2);
  expect(plan.issues).toEqual([]);
});

test('un teléfono sin dígitos se descarta pero la fila se importa', () => {
  const plan = parseGuestCsv('Nombre,Telefono\nLuis,n/a');
  expect(plan.rows).toEqual([{ fullName: 'Luis' }]);
  expect(plan.issues).toEqual([
    expect.objectContaining({ line: 2, code: 'bad_phone' }),
  ]);
});

test('corta en MAX_IMPORT_ROWS con un único aviso', () => {
  const lines = ['Nombre', ...Array.from({ length: MAX_IMPORT_ROWS + 5 }, (_, i) => `Invitado ${i}`)];
  const plan = parseGuestCsv(lines.join('\n'));
  expect(plan.rows).toHaveLength(MAX_IMPORT_ROWS);
  expect(plan.total).toBe(MAX_IMPORT_ROWS + 5);
  expect(plan.issues.filter((i) => i.code === 'too_many_rows')).toHaveLength(1);
});

test('texto vacío no produce filas ni problemas', () => {
  expect(parseGuestCsv('')).toEqual({ rows: [], issues: [], total: 0, hasHeader: false });
  expect(parseGuestCsv('  \n\t\n')).toEqual({ rows: [], issues: [], total: 0, hasHeader: false });
});

test('comillas sin cerrar se informan y no se pierde lo ya leído', () => {
  const plan = parseGuestCsv('Nombre\n"Ana');
  expect(plan.rows).toEqual([{ fullName: 'Ana' }]);
  expect(plan.issues).toEqual([expect.objectContaining({ line: 2, code: 'unclosed_quote' })]);
});

test('una sola columna de nombres funciona sin encabezado', () => {
  const plan = parseGuestCsv('Ana Pérez\nLuis Gómez\n\n');
  expect(plan.rows).toEqual([{ fullName: 'Ana Pérez' }, { fullName: 'Luis Gómez' }]);
  expect(plan.total).toBe(2);
});

test('phoneDigits ignora formato', () => {
  expect(phoneDigits('+54 (9) 11-5555.1234')).toBe('5491155551234');
});

test('resumen para la UI en singular y con problemas', () => {
  const ok = parseGuestCsv('Nombre\nAna');
  expect(formatGuestImportSummary(ok)).toBe('1 invitado listo');
  const mixed = parseGuestCsv('Nombre,Telefono\nAna,1155551234\n,1155559999');
  expect(formatGuestImportSummary(mixed)).toBe('1 listo · 1 con problemas (1 sin nombre)');
});

// HITO 93: reimportar la lista no vuelve a crear a nadie. El parser recibe los
// invitados ya guardados en el evento y los informa como `already_exists`.

test('sin invitados guardados el resultado es idéntico al de antes', () => {
  const text = 'Nombre,Telefono\nAna,1155551234\nLuis,1155559999';
  expect(parseGuestCsv(text, { existing: [] })).toEqual(parseGuestCsv(text));
});

test('reimportar la misma lista no propone ninguna fila nueva', () => {
  const text = 'Nombre,Telefono\nAna Pérez,+54 9 11 5555-1234\nLuis Gómez,1155559999';
  const plan = parseGuestCsv(text, {
    existing: [
      { fullName: 'Ana Pérez', phone: '+54 9 11 5555-1234' },
      { fullName: 'Luis Gómez', phone: '1155559999' },
    ],
  });
  expect(plan.rows).toEqual([]);
  expect(plan.total).toBe(2);
  expect(plan.issues.map((i) => i.code)).toEqual(['already_exists', 'already_exists']);
  expect(plan.issues.map((i) => i.line)).toEqual([2, 3]);
});

test('el mismo nombre con otro teléfono es otra persona', () => {
  const plan = parseGuestCsv('Nombre,Telefono\nJuan Pérez,1155552222', {
    existing: [{ fullName: 'Juan Pérez', phone: '1155551111' }],
  });
  expect(plan.rows).toEqual([{ fullName: 'Juan Pérez', phone: '1155552222' }]);
  expect(plan.issues).toEqual([]);
});

test('si el guardado no tiene teléfono, el nombre alcanza para saltearlo', () => {
  const plan = parseGuestCsv('Nombre,Telefono\nAna,1155551234', {
    existing: [{ fullName: 'Ana' }],
  });
  expect(plan.rows).toEqual([]);
  expect(plan.issues).toEqual([expect.objectContaining({ code: 'already_exists' })]);
});

test('si el pegado no trae teléfono, el nombre alcanza para saltearlo', () => {
  const plan = parseGuestCsv('Nombre\nAna', {
    existing: [{ fullName: 'Ana', phone: '1155551234' }],
  });
  expect(plan.rows).toEqual([]);
  expect(plan.issues).toEqual([expect.objectContaining({ code: 'already_exists' })]);
});

test('acentos, mayúsculas y espacios de más no esquivan el duplicado', () => {
  const plan = parseGuestCsv('Nombre,Telefono\n  ANA   PEREZ ,1155551234', {
    existing: [{ fullName: 'Ana Pérez', phone: '11 5555-1234' }],
  });
  expect(plan.rows).toEqual([]);
  expect(plan.issues).toEqual([expect.objectContaining({ code: 'already_exists' })]);
});

test('un duplicado en el texto se informa como duplicado, no como existente', () => {
  const plan = parseGuestCsv('Nombre,Telefono\nAna,1155551234\nAna,1155551234', {
    existing: [{ fullName: 'Ana', phone: '1155551234' }],
  });
  expect(plan.rows).toEqual([]);
  expect(plan.issues.map((i) => i.code)).toEqual(['already_exists', 'duplicate']);
});

test('los que ya están no cuentan como listos en el resumen', () => {
  const plan = parseGuestCsv('Nombre\nAna\nLuis', {
    existing: [{ fullName: 'Ana' }],
  });
  expect(formatGuestImportSummary(plan)).toBe('1 listo · 1 con problemas (1 ya en la lista)');
});

test('sameGuest compara nombre y teléfonos sin contradecirlos', () => {
  expect(sameGuest({ fullName: 'Ana' }, { fullName: 'ana ' })).toBe(true);
  expect(sameGuest({ fullName: 'Ana', phone: '11 5555-1234' }, { fullName: 'Ana', phone: '1155551234' })).toBe(true);
  expect(sameGuest({ fullName: 'Ana', phone: '1155551234' }, { fullName: 'Ana', phone: '1155559999' })).toBe(false);
  expect(sameGuest({ fullName: 'Ana', phone: '1155551234' }, { fullName: 'Ana' })).toBe(true);
  expect(sameGuest({ fullName: 'Ana' }, { fullName: 'Luis' })).toBe(false);
});

test('normalizeGuestName deja el nombre comparable', () => {
  expect(normalizeGuestName('  José   María  ')).toBe('jose maria');
});

test('un teléfono con otro prefijo de país no se reconoce como el mismo', () => {
  // Límite conocido: se comparan dígitos, no se normaliza a E.164.
  const plan = parseGuestCsv('Nombre,Telefono\nAna,1155551234', {
    existing: [{ fullName: 'Ana', phone: '+54 9 11 5555-1234' }],
  });
  expect(plan.rows).toHaveLength(1);
  expect(plan.issues).toEqual([]);
});
