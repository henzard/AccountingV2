import type { CSVTransactionRow } from './ImportCSVUseCase';

export interface ParseCSVOptions {
  /**
   * Column mapping configuration.
   * Keys are CSV column names (case-insensitive), values are the field names.
   */
  columnMapping?: {
    date?: string;
    description?: string;
    amount?: string;
    payee?: string;
  };
  /**
   * Date format: 'YYYY-MM-DD', 'DD/MM/YYYY', etc.
   * Default: auto-detect common formats
   */
  dateFormat?: 'auto' | 'YYYY-MM-DD' | 'DD/MM/YYYY' | 'MM/DD/YYYY';
  /**
   * Decimal separator: '.' or ','
   * Default: auto-detect
   */
  decimalSeparator?: 'auto' | '.' | ',';
  /**
   * Thousands separator: ',' or ' ' or '.' or ''
   * Default: auto-detect
   */
  thousandsSeparator?: 'auto' | ',' | ' ' | '.' | '';
}

export interface ParseCSVResult {
  success: boolean;
  rows?: CSVTransactionRow[];
  errors?: string[];
}

/**
 * Parses CSV bank statement data into transaction rows.
 *
 * Supports:
 * - Auto-detection of date formats (YYYY-MM-DD, DD/MM/YYYY, MM/DD/YYYY)
 * - Auto-detection of decimal/thousands separators (1,234.56 vs 1 234,56)
 * - Flexible column mapping
 * - Validation and error reporting
 */
export function parseCSV(csvContent: string, options: ParseCSVOptions = {}): ParseCSVResult {
  const { records, unterminated } = splitRecords(csvContent);

  if (unterminated) {
    return {
      success: false,
      errors: [
        'Unterminated quoted field: a quote was opened and never closed, so the rest of the file was read as part of it. Check for a stray " character.',
      ],
    };
  }

  if (records.length < 2) {
    return { success: false, errors: ['CSV must have at least a header row and one data row'] };
  }

  const headers = parseCSVLine(records[0].text);

  // Determine column indices
  const columnMapping = options.columnMapping || {};
  const dateCol = findColumn(headers, columnMapping.date || 'date');
  const descCol = findColumn(headers, columnMapping.description || 'description');
  const amountCol = findColumn(headers, columnMapping.amount || 'amount');
  const payeeCol = findColumn(headers, columnMapping.payee || 'payee');

  if (dateCol === -1) {
    return { success: false, errors: ['Could not find date column in CSV header'] };
  }
  if (descCol === -1) {
    return { success: false, errors: ['Could not find description column in CSV header'] };
  }
  if (amountCol === -1) {
    return { success: false, errors: ['Could not find amount column in CSV header'] };
  }

  const rows: CSVTransactionRow[] = [];
  const errors: string[] = [];

  for (let i = 1; i < records.length; i++) {
    // The record's OWN first line in the original file, not its index among the
    // surviving records: a blank line before a bad row used to shift every
    // reported line number, sending the reader to the wrong place.
    const lineNum = records[i].line;
    const fields = parseCSVLine(records[i].text);

    if (fields.length < Math.max(dateCol, descCol, amountCol) + 1) {
      errors.push(`Line ${lineNum}: Not enough columns`);
      continue;
    }

    const dateStr = fields[dateCol].trim();
    const descStr = fields[descCol].trim();
    const amountStr = fields[amountCol].trim();
    const payeeStr = payeeCol !== -1 ? fields[payeeCol]?.trim() : undefined;

    // Parse date
    const date = parseDate(dateStr, options.dateFormat);
    if (!date) {
      errors.push(`Line ${lineNum}: Invalid date format: ${dateStr}`);
      continue;
    }

    // Parse amount
    const amountCents = parseAmount(
      amountStr,
      options.decimalSeparator,
      options.thousandsSeparator,
    );
    if (amountCents === null) {
      errors.push(`Line ${lineNum}: Invalid amount: ${amountStr}`);
      continue;
    }

    rows.push({
      date,
      description: descStr,
      // Signed, exactly as the statement wrote it. Discarding the sign here was
      // the defect that made every credit — salary, refund, transfer in — import
      // as spending of the same size. ImportCSVUseCase decides what a sign MEANS
      // via its `amountConvention`; the parser's job is to report, not to judge.
      amount: amountCents,
      payee: payeeStr,
    });
  }

  if (rows.length === 0 && errors.length > 0) {
    return { success: false, errors };
  }

  return { success: true, rows, errors: errors.length > 0 ? errors : undefined };
}

/**
 * Splits CSV text into logical records, each with the line it started on.
 *
 * A newline inside a quoted field is part of the field, not a record boundary —
 * a multi-line description ("Store\nBranch") used to be torn into two rows, one
 * with a truncated description and one reported as a bad row. Blank lines are
 * dropped, but their offsets are kept so reported line numbers still point at
 * the right line of the original file.
 */
function splitRecords(csvContent: string): {
  records: Array<{ text: string; line: number }>;
  unterminated: boolean;
} {
  const normalized = csvContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const records: Array<{ text: string; line: number }> = [];

  let current = '';
  let inQuotes = false;
  let line = 1;
  let recordStartLine = 1;

  const flush = (): void => {
    if (current.trim().length > 0) records.push({ text: current, line: recordStartLine });
    current = '';
  };

  for (let i = 0; i < normalized.length; i++) {
    const char = normalized[i];

    if (char === '"') {
      // Keep the quotes: parseCSVLine does the unescaping.
      if (inQuotes && normalized[i + 1] === '"') {
        current += '""';
        i++;
      } else {
        inQuotes = !inQuotes;
        current += char;
      }
    } else if (char === '\n') {
      line++;
      if (inQuotes) {
        current += char;
      } else {
        flush();
        recordStartLine = line;
      }
    } else {
      current += char;
    }
  }

  flush();
  // A quote that is opened and never closed used to be flushed like any other
  // record: every following line was absorbed into the open field, so a file of
  // twenty transactions returned ONE row with success: true and the other
  // nineteen inside its payee. Silent data loss is worse than a rejected file.
  return { records, unterminated: inQuotes };
}

function parseCSVLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];

    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === ',' && !inQuotes) {
      result.push(current);
      current = '';
    } else {
      current += char;
    }
  }

  result.push(current);
  return result;
}

function findColumn(headers: string[], target: string): number {
  const targetLower = target.toLowerCase();
  return headers.findIndex((h) => h.toLowerCase().trim() === targetLower);
}

/**
 * Builds an ISO date, or null when the calendar has no such day.
 *
 * `2026-02-30` and `2026-13-40` used to pass through untouched and be stored as
 * transaction dates. The round-trip through UTC catches month and day bounds and
 * leap years together, without a table of month lengths.
 */
function toIsoDate(yearStr: string, monthStr: string, dayStr: string): string | null {
  const year = parseInt(yearStr, 10);
  const month = parseInt(monthStr, 10);
  const day = parseInt(dayStr, 10);

  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return `${yearStr}-${monthStr.padStart(2, '0')}-${dayStr.padStart(2, '0')}`;
}

function parseDate(dateStr: string, format: ParseCSVOptions['dateFormat'] = 'auto'): string | null {
  if (!dateStr) return null;

  // Try YYYY-MM-DD first (ISO format)
  if (format === 'auto' || format === 'YYYY-MM-DD') {
    const isoMatch = dateStr.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (isoMatch) {
      const [, year, month, day] = isoMatch;
      return toIsoDate(year, month, day);
    }
  }

  const slashMatch = dateStr.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);

  // Try DD/MM/YYYY
  if (format === 'auto' || format === 'DD/MM/YYYY') {
    if (slashMatch) {
      const [, day, month, year] = slashMatch;
      // An EXPLICIT 'DD/MM/YYYY' states what the file is; it is not a guess to
      // be second-guessed. Requiring day > 12 here rejected every date in the
      // first twelve days of a month — about 40% of a statement — because the
      // MM/DD fallback below is gated on the format too. The ambiguity test
      // belongs to auto-detection alone.
      if (format === 'DD/MM/YYYY' || parseInt(day, 10) > 12) {
        return toIsoDate(year, month, day);
      }
    }
  }

  // Try MM/DD/YYYY
  if (format === 'auto' || format === 'MM/DD/YYYY') {
    if (slashMatch) {
      const [, month, day, year] = slashMatch;
      return toIsoDate(year, month, day);
    }
  }

  return null;
}

function parseAmount(
  amountStr: string,
  decimalSep: ParseCSVOptions['decimalSeparator'] = 'auto',
  thousandsSep: ParseCSVOptions['thousandsSeparator'] = 'auto',
): number | null {
  if (!amountStr) return null;

  let cleaned = amountStr.trim();

  // Read the sign BEFORE stripping currency symbols. Stripping first left the
  // minus of "-R 1 234,56" stranded in front of an unstripped "R", and the whole
  // row failed to parse. Banks put the sign in all three places:
  //   -R 1 234,56   (before the symbol)
  //   R -1 234,56   (after it)
  //   1 234,56-     (trailing, common in older exports)
  // and brackets instead of a minus. Only a minus that sits outside the digits
  // counts, so an inner hyphen never silently flips a row's direction.
  // Take the outer currency symbol and padding off first, so the sign is read
  // against the number itself. Brackets sit on either side of the symbol
  // depending on the bank — "(R 50,00)" and "R (50,00)" both occur — and
  // checking only the raw string missed the second, which then imported as a
  // CREDIT under the default convention: a debit booked as income.
  const bare = cleaned.replace(/^[R$£€¥₹\s]+/, '').replace(/[R$£€¥₹\s]+$/, '');

  const firstDigit = bare.search(/\d/);
  const isNegative =
    (bare.startsWith('(') && bare.endsWith(')')) ||
    (cleaned.startsWith('(') && cleaned.endsWith(')')) ||
    (firstDigit >= 0 && bare.slice(0, firstDigit).includes('-')) ||
    bare.endsWith('-');

  // Now remove the sign characters, then any currency symbol the brackets were
  // hiding. Inner spaces survive: "1 234,56" still needs them for
  // thousands-separator detection below.
  // A leading '+' is a sign too. Sign removal stripped '(', ')' and '-' but not
  // '+', so "+12.50" reached the whole-token check below with the sign still
  // attached, failed it, and came back as "Invalid amount" -- a credit row the
  // statement wrote explicitly as positive, skipped. Strip it here rather than
  // widening the check, so the check stays strict about everything else.
  cleaned = bare.replace(/[()-]/g, '').replace(/^\+/, '');
  cleaned = cleaned
    .replace(/^[R$£€¥₹\s]+/, '')
    .replace(/[R$£€¥₹\s]+$/, '')
    .trim();

  // What the caller actually asked for. Inference below assigns BOTH separators
  // whenever EITHER is 'auto', so an explicit decimalSeparator was silently
  // overwritten: "12,5" with { decimalSeparator: ',' } took the lone-comma
  // branch, which decided the comma was a thousands separator, and R12.50
  // imported as R125.00 with no error. The caller's choice wins at the end.
  const explicitDecimal = decimalSep === 'auto' ? null : decimalSep;
  const explicitThousands = thousandsSep === 'auto' ? null : thousandsSep;

  // Auto-detect format if needed
  if (decimalSep === 'auto' || thousandsSep === 'auto') {
    // Look for patterns to determine the format
    const hasComma = cleaned.includes(',');
    const hasPeriod = cleaned.includes('.');
    const hasSpace = /\s/.test(cleaned);

    if (hasComma && hasPeriod) {
      // Both comma and period present
      // Check which comes last - that's the decimal separator
      const lastCommaIdx = cleaned.lastIndexOf(',');
      const lastPeriodIdx = cleaned.lastIndexOf('.');

      if (lastCommaIdx > lastPeriodIdx) {
        // European: 1.234,56
        decimalSep = ',';
        thousandsSep = '.';
      } else {
        // US: 1,234.56
        decimalSep = '.';
        thousandsSep = ',';
      }
    } else if (hasComma && !hasPeriod) {
      // Only comma - could be decimal or thousands
      // If comma has exactly 2 digits after it, it's likely decimal
      if (/,\d{2}$/.test(cleaned)) {
        decimalSep = ',';
        thousandsSep = hasSpace ? ' ' : '';
      } else {
        // Likely thousands separator
        decimalSep = '.';
        thousandsSep = ',';
      }
    } else if (hasPeriod && !hasComma) {
      // Only period - could be decimal or thousands
      // If period has 1-3 digits after it, it's likely decimal (handles .5, .50, .999)
      // If it has exactly 3 digits and no more periods, likely decimal
      if (/\.\d{1,3}$/.test(cleaned) && (cleaned.match(/\./g) || []).length === 1) {
        decimalSep = '.';
        thousandsSep = hasSpace ? ' ' : ',';
      } else {
        // Multiple periods or other pattern - likely thousands separator (European)
        decimalSep = ',';
        thousandsSep = '.';
      }
    } else if (hasSpace) {
      // Only spaces (South African format: 1 234,56)
      // Look for comma - if present, it's the decimal
      if (cleaned.includes(',')) {
        decimalSep = ',';
        thousandsSep = ' ';
      } else {
        // Spaces only, assume period decimal
        decimalSep = '.';
        thousandsSep = ' ';
      }
    } else {
      // No separators - default to US format
      decimalSep = '.';
      thousandsSep = ',';
    }
  }

  // Whatever was inferred, an explicit option is the truth about this file.
  if (explicitDecimal !== null) decimalSep = explicitDecimal;
  if (explicitThousands !== null) thousandsSep = explicitThousands;

  // One character cannot be both. Dropping grouping on a collision was wrong:
  // "1.234" with { decimalSeparator: ',' } inferred '.' decimal and ',' grouping,
  // the explicit ',' then collided with the inferred grouping, grouping went to
  // '' -- so the '.' was never stripped and R1,234.00 imported as R1.23. A
  // thousandfold under-read, reported as success, on the very option meant to
  // prevent it. When one separator is explicit and the other was only inferred,
  // the inferred one becomes the explicit one's complement: a comma decimal
  // means period grouping, and a period decimal means comma grouping.
  if (decimalSep === thousandsSep) {
    if (explicitDecimal !== null && explicitThousands === null) {
      thousandsSep = explicitDecimal === ',' ? '.' : ',';
    } else if (explicitThousands !== null && explicitDecimal === null) {
      decimalSep = explicitThousands === '.' ? ',' : '.';
    } else {
      // Both explicit and identical: the caller contradicted itself. Keep the
      // decimal, which is the one that changes the value, and drop grouping.
      thousandsSep = '';
    }
  }

  // Now clean up: remove thousands separator, keep decimal
  if (thousandsSep === ',') {
    cleaned = cleaned.replace(/,/g, '');
  } else if (thousandsSep === ' ') {
    cleaned = cleaned.replace(/\s+/g, '');
  } else if (thousandsSep === '.') {
    cleaned = cleaned.replace(/\./g, '');
  }

  // Convert decimal separator to period if needed
  if (decimalSep === ',') {
    cleaned = cleaned.replace(',', '.');
  }

  // Validate the WHOLE token. parseFloat stops at the first character it cannot
  // use and keeps what it has, so "12.50oops" came back as a valid amount — and
  // because the trailing text also defeated decimal detection, it was read as
  // R1,250.00 rather than R12.50. A hundredfold error, reported as success.
  // A leading-dot amount (".5") parsed before this check and still should.
  if (!/^(\d+(\.\d+)?|\.\d+)$/.test(cleaned)) return null;

  const parsed = parseFloat(cleaned);
  if (isNaN(parsed)) return null;

  const cents = Math.round(Math.abs(parsed) * 100);
  return isNegative ? -cents : cents;
}
