// Decorador de columna cifrada para los modelos WatermelonDB (HITO 54).
//
// Se usa igual que `@field`, pero el valor vive sellado en `_raw` y se abre al
// leerlo: la UI y el repositorio siguen escribiendo `guest.phone = '...'` sin
// enterarse.
//
// Babel compila los decoradores en modo legacy: el decorador tiene que DEVOLVER
// el descriptor (como hace `@field` internamente), no definir la propiedad. Por
// eso se replica la forma de `@nozbe/watermelondb/decorators/field`, incluido
// `this.asModel` (gancho que usa WatermelonDB para componer decoradores como
// `@readonly @date(...)`).

import { FieldCryptoError, openColumnValue, sealColumnValue } from './fieldCrypto';

interface DecoratedModel {
  asModel: {
    _getRaw(column: string): unknown;
    _setRaw(column: string, value: unknown): void;
  };
}

interface PropertyDescriptorLike {
  configurable?: boolean;
  enumerable?: boolean;
  get?: () => unknown;
  set?: (value: unknown) => void;
  initializer?: () => unknown;
}

const warned = new Set<string>();

function warnOnce(table: string, column: string, message: string): void {
  const key = `${table}.${column}`;
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`[db] ${key}: ${message}`);
}

export function encryptedField(column: string, table: string) {
  // `any` es deliberado: TypeScript tipa los decoradores legacy como `void`,
  // pero Babel los usa devolviendo el descriptor (igual que WatermelonDB).
  return function (_target: object, key: string, descriptor?: PropertyDescriptorLike): any {
    if (descriptor?.get || descriptor?.set) {
      throw new Error(`@encryptedField no admite getters/setters (${key})`);
    }
    return {
      configurable: true,
      enumerable: true,
      get(this: DecoratedModel): unknown {
        const model = this.asModel;
        const raw = model._getRaw(column);
        try {
          return openColumnValue(table, column, raw);
        } catch (error) {
          // La UI no puede lanzar por un dato ilegible: se degrada a vacío y se
          // avisa una vez. Nunca se devuelve el sobre (sería mostrar cifrado).
          const code = error instanceof FieldCryptoError ? error.code : 'AUTH';
          warnOnce(table, column, `no se pudo abrir (${code}); se muestra vacío`);
          return '';
        }
      },
      set(this: DecoratedModel, value: unknown): void {
        this.asModel._setRaw(column, sealColumnValue(table, column, value));
      },
    };
  };
}

/** Solo para tests: permite volver a ver los avisos. */
export function resetEncryptedFieldWarnings(): void {
  warned.clear();
}
