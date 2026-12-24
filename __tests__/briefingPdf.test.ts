import { buildBriefingPdfHtml } from '../src/logistics/briefingPdf';

const base = {
  event: 'Boda A & B',
  date: '2027-05-10',
  venue: 'Salón',
  guests: 120,
  maxBudget: 5000,
  requirements: 'Catering y música',
  contact: 'organizador@example.com',
};

test('escapa datos no confiables antes de generar HTML para PDF', () => {
  const html = buildBriefingPdfHtml({
    ...base,
    event: '<img src=x onerror=alert(1)>',
    requirements: '</pre><script>alert(1)</script>',
    contact: '" onmouseover="alert(1)',
  });
  expect(html).not.toContain('<img src=x');
  expect(html).not.toContain('<script>alert(1)</script>');
  expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  expect(html).toContain('&lt;/pre&gt;&lt;script&gt;');
});

