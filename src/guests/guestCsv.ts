// HITO 92: carga masiva de invitados desde CSV o texto pegado.
//
// Lógica pura (sin WatermelonDB ni red) para poder probar el parser completo en
// CI. La escritura local-first vive en `repository.importGuests`.
//
// El organizador suele tener la lista en una planilla: Excel en español exporta
// con `;`, Google Sheets con `,`, y copiar/pegar desde la planilla produce
// tabulaciones. Se detecta el separador de la primera línea en vez de exigir
// uno fijo.

export interface GuestImportRow {
  fullName: string;
  phone?: string;
  dietary?: string;
  tableId?: string;
}

export type GuestImportIssueCode =
  | 'missing_name'
  | 'duplicate'
  | 'already_exists'
  | 'bad_phone'
  | 'too_many_rows'
  | 'unclosed_quote';

export interface GuestImportIssue {
  /** Línea (1-based) del texto pegado donde empieza la fila. */
  line: number;
  code: GuestImportIssueCode;
  detail?: string;
}

export interface GuestImportPlan {
  rows: GuestImportRow[];
  issues: GuestImportIssue[];
  /** Filas de datos leídas (sin encabezado ni líneas vacías), aun las rechazadas. */
  total: number;
  /** `true` si la primera fila se interpretó como encabezado. */
  hasHeader: boolean;
}

/** Invitado ya guardado en el evento, para no volver a crearlo al reimportar. */
export interface ExistingGuest {
  fullName: string;
  phone?: string | null;
}

export interface GuestImportOptions {
  existing?: ExistingGuest[];
}

/**
 * Tope por importación. Pegar miles de filas de una vez congela la UI y genera
 * un push enorme; se corta con un aviso explícito en vez de truncar en silencio.
 */
export const MAX_IMPORT_ROWS = 300;

type Column = 'name' | 'phone' | 'dietary' | 'table';

const HEADER_ALIASES: Record<Column, string[]> = {
  name: ['nombre', 'nombres', 'name', 'fullname', 'full name', 'invitado', 'invitada', 'guest'],
  phone: ['telefono', 'tel', 'phone', 'celular', 'movil', 'whatsapp', 'contacto'],
  dietary: ['dieta', 'dietary', 'restriccion', 'restricciones', 'alimentacion', 'alergia', 'alergias'],
  table: ['mesa', 'table', 'mesaid', 'tableid', 'mesa id'],
};

/** Minúsculas, sin acentos y con espacios colapsados, para comparar encabezados. */
export function normalizeHeader(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[_\s]+/g, ' ')
    .trim();
}

function columnFor(field: string): Column | null {
  const key = normalizeHeader(field);
  for (const column of Object.keys(HEADER_ALIASES) as Column[]) {
    if (HEADER_ALIASES[column].some((alias) => normalizeHeader(alias) === key)) return column;
  }
  return null;
}

interface ScannedRecord {
  fields: string[];
  /** Línea física donde arranca el registro (las comillas pueden contener saltos). */
  line: number;
}

interface ScanResult {
  records: ScannedRecord[];
  /** `false` si el texto termina dentro de comillas. */
  closed: boolean;
}

/**
 * Escáner RFC 4180 tolerante: comillas dobles al inicio de campo, `""` como
 * comilla literal y saltos de línea dentro de comillas. Una comilla suelta en
 * medio de un campo se conserva tal cual (Excel a veces exporta así).
 */
export function scanRecords(text: string, delimiter: string): ScanResult {
  const records: ScannedRecord[] = [];
  let fields: string[] = [];
  let field = '';
  let line = 1;
  let recordLine = 1;
  let inQuotes = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      if (ch === '\n') line += 1;
      field += ch;
      i += 1;
      continue;
    }

    if (ch === '"' && field === '') {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === delimiter) {
      fields.push(field);
      field = '';
      i += 1;
      continue;
    }
    if (ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '\n') {
      fields.push(field);
      records.push({ fields, line: recordLine });
      fields = [];
      field = '';
      line += 1;
      recordLine = line;
      i += 1;
      continue;
    }
    field += ch;
    i += 1;
  }

  if (field !== '' || fields.length > 0) {
    fields.push(field);
    records.push({ fields, line: recordLine });
  }

  return { records, closed: !inQuotes };
}

/** Cuenta separadores en la primera línea física, ignorando los que están entre comillas. */
export function detectDelimiter(text: string): string {
  const candidates = [';', ',', '\t'];
  const counts = new Map(candidates.map((c) => [c, 0]));
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') {
        i += 1;
        continue;
      }
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && ch === '\n') break;
    if (!inQuotes && counts.has(ch)) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }

  let best = ',';
  let bestCount = 0;
  for (const candidate of candidates) {
    const count = counts.get(candidate) ?? 0;
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  return best;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Sólo dígitos, para comparar teléfonos con o sin formato. */
export function phoneDigits(phone: string): string {
  return phone.replace(/\D+/g, '');
}

/** Nombre comparable: sin acentos, minúsculas y con espacios colapsados. */
export function normalizeGuestName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function dedupeKey(name: string, phone: string): string {
  const normalizedName = normalizeGuestName(name);
  const digits = phoneDigits(phone);
  // Sin teléfono no hay forma de distinguir dos homónimos; se deduplica por
  // nombre para que pegar la misma lista dos veces no cargue todo duplicado.
  return digits.length >= 4 ? `${normalizedName}|${digits}` : normalizedName;
}

/**
 * Dos registros son el mismo invitado si el nombre coincide y los teléfonos no se
 * contradicen: si ambos tienen teléfono deben ser iguales, pero si alguno no lo
 * tiene el nombre alcanza. Así dos homónimos con teléfonos distintos siguen
 * siendo dos personas, y reimportar una lista sin teléfonos no duplica.
 */
export function sameGuest(a: ExistingGuest, b: ExistingGuest): boolean {
  if (normalizeGuestName(a.fullName) !== normalizeGuestName(b.fullName)) return false;
  const digitsA = phoneDigits(a.phone ?? '');
  const digitsB = phoneDigits(b.phone ?? '');
  return digitsA.length < 4 || digitsB.length < 4 || digitsA === digitsB;
}

/** Índice nombre normalizado → teléfonos (dígitos) de los invitados guardados. */
function indexExisting(existing: ExistingGuest[]): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const guest of existing) {
    const key = normalizeGuestName(guest.fullName ?? '');
    if (!key) continue;
    const digits = phoneDigits(guest.phone ?? '');
    const phones = index.get(key);
    if (phones) phones.push(digits);
    else index.set(key, [digits]);
  }
  return index;
}

function alreadyInEvent(
  index: Map<string, string[]>,
  fullName: string,
  phone: string,
): boolean {
  const phones = index.get(normalizeGuestName(fullName));
  if (!phones) return false;
  const digits = phoneDigits(phone);
  if (digits.length < 4) return true;
  return phones.some((stored) => stored.length < 4 || stored === digits);
}

function cleanPhone(raw: string): { phone?: string; issue?: 'bad_phone' } {
  const trimmed = raw.replace(/^'+/, '').trim();
  if (!trimmed) return {};
  if (phoneDigits(trimmed).length < 4) return { issue: 'bad_phone' };
  return { phone: trimmed };
}

/**
 * Convierte texto CSV/TSV en filas listas para importar, con el detalle de lo
 * que se descartó. Nunca lanza por datos del usuario: los problemas se devuelven
 * como `issues` para mostrarlos antes de escribir.
 */
export function parseGuestCsv(input: string, options: GuestImportOptions = {}): GuestImportPlan {
  const issues: GuestImportIssue[] = [];
  const rows: GuestImportRow[] = [];
  const existingIndex = indexExisting(options.existing ?? []);
  const text = stripBom(input);
  if (!text.trim()) return { rows, issues, total: 0, hasHeader: false };

  const delimiter = detectDelimiter(text);
  const scan = scanRecords(text, delimiter);
  if (!scan.closed) {
    issues.push({
      line: scan.records.length > 0 ? scan.records[scan.records.length - 1].line : 1,
      code: 'unclosed_quote',
      detail: 'Falta cerrar unas comillas; revisá el final del texto',
    });
  }

  const dataRecords = scan.records.filter((record) =>
    record.fields.some((field) => field.trim() !== ''),
  );
  if (dataRecords.length === 0) return { rows, issues, total: 0, hasHeader: false };

  const first = dataRecords[0];
  const headerColumns = first.fields.map(columnFor);
  const hasHeader = headerColumns.some((column) => column !== null);

  const indexOf = (column: Column): number =>
    hasHeader ? headerColumns.indexOf(column) : -1;

  const columnIndex: Record<Column, number> = hasHeader
    ? { name: indexOf('name'), phone: indexOf('phone'), dietary: indexOf('dietary'), table: indexOf('table') }
    : { name: 0, phone: 1, dietary: 2, table: 3 };

  const body = hasHeader ? dataRecords.slice(1) : dataRecords;
  const seen = new Set<string>();
  let total = 0;
  let capped = false;

  for (const record of body) {
    total += 1;
    if (total > MAX_IMPORT_ROWS) {
      if (!capped) {
        issues.push({
          line: record.line,
          code: 'too_many_rows',
          detail: `Máximo ${MAX_IMPORT_ROWS} filas por importación`,
        });
        capped = true;
      }
      continue;
    }

    const value = (column: Column): string => {
      const index = columnIndex[column];
      return index >= 0 ? (record.fields[index] ?? '').trim() : '';
    };

    const fullName = value('name').replace(/\s+/g, ' ');
    if (!fullName) {
      issues.push({ line: record.line, code: 'missing_name' });
      continue;
    }

    const phoneResult = cleanPhone(value('phone'));
    if (phoneResult.issue) {
      issues.push({
        line: record.line,
        code: 'bad_phone',
        detail: `"${value('phone')}" no parece un teléfono; se importa sin él`,
      });
    }

    const phone = phoneResult.phone;
    const key = dedupeKey(fullName, phone ?? '');
    if (seen.has(key)) {
      issues.push({
        line: record.line,
        code: 'duplicate',
        detail: `${fullName} ya aparece en el texto`,
      });
      continue;
    }
    seen.add(key);

    if (alreadyInEvent(existingIndex, fullName, phone ?? '')) {
      issues.push({
        line: record.line,
        code: 'already_exists',
        detail: `${fullName} ya está en la lista del evento`,
      });
      continue;
    }

    const dietary = value('dietary');
    const tableId = value('table');
    rows.push({
      fullName,
      ...(phone ? { phone } : {}),
      ...(dietary ? { dietary } : {}),
      ...(tableId ? { tableId } : {}),
    });
  }

  return { rows, issues, total, hasHeader };
}

const ISSUE_LABELS: Record<GuestImportIssueCode, string> = {
  missing_name: 'sin nombre',
  duplicate: 'duplicada',
  already_exists: 'ya en la lista',
  bad_phone: 'teléfono inválido',
  too_many_rows: 'demasiadas filas',
  unclosed_quote: 'comillas sin cerrar',
};

/** Resumen corto para la UI: "12 listos · 3 con problemas (1 duplicada, 2 sin nombre)". */
export function formatGuestImportSummary(plan: GuestImportPlan): string {
  const ready = plan.rows.length;
  if (plan.issues.length === 0) {
    return ready === 1 ? '1 invitado listo' : `${ready} invitados listos`;
  }
  const counts = new Map<GuestImportIssueCode, number>();
  for (const issue of plan.issues) {
    counts.set(issue.code, (counts.get(issue.code) ?? 0) + 1);
  }
  const detail = [...counts.entries()]
    .map(([code, count]) => `${count} ${ISSUE_LABELS[code]}`)
    .join(', ');
  const readyText = ready === 1 ? '1 listo' : `${ready} listos`;
  return `${readyText} · ${plan.issues.length} con problemas (${detail})`;
}
