import { escapeHtml, landingHtml } from '../src/invites/landing';

const base = {
  couple: 'A & B', dateISO: '2026-12-12T14:00:00Z', venue: 'Salón', mapsUrl: 'https://maps.google.com/?q=x',
  dressCode: 'Formal', cbu: '123', alias: 'BODA.2026', rsvpEndpoint: 'https://api.eventops.app/rsvp', slug: 'abc12345',
};

test('escapa HTML de terceros', () => {
  expect(escapeHtml('<script>alert(1)</script>')).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
  const html = landingHtml({ ...base, couple: '<img src=x onerror=y>' });
  expect(html).not.toContain('<img src=x');
  expect(html).toContain('&lt;img src=x');
});

test('bloquea javascript: en URLs y exige ISO estricto sin inyección en script', () => {
  const html = landingHtml({ ...base, mapsUrl: 'javascript:alert(1)' });
  expect(html).not.toContain('javascript:');
  expect(() => landingHtml({ ...base, dateISO: '");alert(1);//' })).toThrow(RangeError);
  expect(() =>
    landingHtml({ ...base, dateISO: '2026-12-12T14:00:00Z");alert(1);//' }),
  ).toThrow(RangeError);
});

test('canonicaliza URL de RSVP antes de insertarla como literal JavaScript', () => {
  const html = landingHtml({
    ...base,
    rsvpEndpoint: 'https://api.eventops.app/rsvp");alert(1);//',
  });
  expect(html).not.toContain('fetch("https://api.eventops.app/rsvp");alert(1)');
  expect(html).toContain('fetch("https://api.eventops.app/rsvp%22);alert(1);//")');
});

test('rechaza slugs que no sean capabilities URL-safe', () => {
  expect(() => landingHtml({ ...base, slug: '"><script>alert(1)</script>' })).toThrow(RangeError);
});
