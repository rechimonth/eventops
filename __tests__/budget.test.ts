import { quoteWithShadow, sumBudget } from '../src/logistics/budget';

test('shadow +20% + IVA', () => {
  const q = quoteWithShadow(1000, 0.21);
  expect(q.tax).toBe(210);
  expect(q.shadow).toBe(200);
  expect(q.total).toBe(1410);
});

test('centavos exactos: 0.1 no deja float espurio', () => {
  expect(quoteWithShadow(0.1, 0.21).total).toBe(0.14);
});

test('monto negativo rechaza', () => {
  expect(() => quoteWithShadow(-5)).toThrow(RangeError);
  expect(() => quoteWithShadow(100, 1.01)).toThrow(RangeError);
});

test('sumBudget acepta filas legacy en porcentaje y las normaliza antes de calcular', () => {
  const t = sumBudget([{ amount: 1000, taxRate: 21 }, { amount: 500, taxRate: 10.5 }]);
  expect(t.tax).toBe(262.5);
  expect(t.total).toBe(1000 + 210 + 200 + 500 + 52.5 + 100);
});

test('sumBudget acumula', () => {
  const t = sumBudget([{ amount: 1000 }, { amount: 500, taxRate: 0.105 }]);
  expect(t.base).toBe(1500);
  expect(t.total).toBe(1410 + 500 + 52.5 + 100);
});
