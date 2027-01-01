import { parseCSV } from '../parseCSV';

describe('parseCSV', () => {
  it('parses basic CSV with standard format', () => {
    const csv = `Date,Description,Amount
2026-09-15,Grocery Store,125.50
2026-09-16,Fuel Station,85.00`;

    const result = parseCSV(csv);

    expect(result.success).toBe(true);
    expect(result.rows).toHaveLength(2);
    expect(result.rows![0]).toEqual({
      date: '2026-09-15',
      description: 'Grocery Store',
      amount: 12550,
      payee: undefined,
    });
    expect(result.rows![1]).toEqual({
      date: '2026-09-16',
      description: 'Fuel Station',
      amount: 8500,
      payee: undefined,
    });
  });

  it('parses CSV with payee column', () => {
    const csv = `Date,Payee,Description,Amount
2026-09-15,Pick n Pay,Groceries,125.50`;

    const result = parseCSV(csv);

    expect(result.success).toBe(true);
    expect(result.rows![0]).toEqual({
      date: '2026-09-15',
      description: 'Groceries',
      amount: 12550,
      payee: 'Pick n Pay',
    });
  });

  it('handles South African format: 1 234,56', () => {
    const csv = `Date,Description,Amount
2026-09-15,Grocery Store,"1 234,56"`;

    const result = parseCSV(csv);

    expect(result.success).toBe(true);
    expect(result.rows![0].amount).toBe(123456);
  });

  it('handles US format: 1,234.56', () => {
    const csv = `Date,Description,Amount
2026-09-15,Grocery Store,"1,234.56"`;

    const result = parseCSV(csv);

    expect(result.success).toBe(true);
    expect(result.rows![0].amount).toBe(123456);
  });

  it('handles European format: 1.234,56', () => {
    const csv = `Date,Description,Amount
2026-09-15,Grocery Store,"1.234,56"`;

    const result = parseCSV(csv, { decimalSeparator: ',', thousandsSeparator: '.' });

    expect(result.success).toBe(true);
    expect(result.rows![0].amount).toBe(123456);
  });

  it('handles currency symbols', () => {
    const csv = `Date,Description,Amount
2026-09-15,Grocery Store,R125.50
2026-09-16,Fuel Station,$85.00`;

    const result = parseCSV(csv);

    expect(result.success).toBe(true);
    expect(result.rows![0].amount).toBe(12550);
    expect(result.rows![1].amount).toBe(8500);
  });

  it('keeps the sign of a bracketed negative amount', () => {
    const csv = `Date,Description,Amount
2026-09-15,Refund,(50.00)`;

    const result = parseCSV(csv);

    expect(result.success).toBe(true);
    // Signed, not absolute: the sign is what tells the importer which way the
    // money moved. Flattening it here made every credit import as spending.
    expect(result.rows![0].amount).toBe(-5000);
  });

  it('keeps the sign of a minus-signed amount', () => {
    const csv = `Date,Description,Amount
2026-09-15,Refund,-50.00`;

    const result = parseCSV(csv);

    expect(result.success).toBe(true);
    // Signed, not absolute: the sign is what tells the importer which way the
    // money moved. Flattening it here made every credit import as spending.
    expect(result.rows![0].amount).toBe(-5000);
  });

  it('parses DD/MM/YYYY date format', () => {
    const csv = `Date,Description,Amount
15/09/2026,Grocery Store,125.50`;

    const result = parseCSV(csv, { dateFormat: 'DD/MM/YYYY' });

    expect(result.success).toBe(true);
    expect(result.rows![0].date).toBe('2026-09-15');
  });

  it('parses MM/DD/YYYY date format', () => {
    const csv = `Date,Description,Amount
09/15/2026,Grocery Store,125.50`;

    const result = parseCSV(csv, { dateFormat: 'MM/DD/YYYY' });

    expect(result.success).toBe(true);
    expect(result.rows![0].date).toBe('2026-09-15');
  });

  it('auto-detects DD/MM/YYYY when day > 12', () => {
    const csv = `Date,Description,Amount
25/09/2026,Grocery Store,125.50`;

    const result = parseCSV(csv);

    expect(result.success).toBe(true);
    expect(result.rows![0].date).toBe('2026-09-25');
  });

  it('handles quoted fields with commas', () => {
    const csv = `Date,Description,Amount
2026-09-15,"Store, Inc.",125.50`;

    const result = parseCSV(csv);

    expect(result.success).toBe(true);
    expect(result.rows![0].description).toBe('Store, Inc.');
  });

  it('handles quoted fields with escaped quotes', () => {
    const csv = `Date,Description,Amount
2026-09-15,"Store ""Mega"" Mart",125.50`;

    const result = parseCSV(csv);

    expect(result.success).toBe(true);
    expect(result.rows![0].description).toBe('Store "Mega" Mart');
  });

  it('returns error for missing date column', () => {
    const csv = `Description,Amount
Grocery Store,125.50`;

    const result = parseCSV(csv);

    expect(result.success).toBe(false);
    expect(result.errors).toContain('Could not find date column in CSV header');
  });

  it('returns error for missing description column', () => {
    const csv = `Date,Amount
2026-09-15,125.50`;

    const result = parseCSV(csv);

    expect(result.success).toBe(false);
    expect(result.errors).toContain('Could not find description column in CSV header');
  });

  it('returns error for missing amount column', () => {
    const csv = `Date,Description
2026-09-15,Grocery Store`;

    const result = parseCSV(csv);

    expect(result.success).toBe(false);
    expect(result.errors).toContain('Could not find amount column in CSV header');
  });

  it('collects errors for invalid rows but continues parsing', () => {
    const csv = `Date,Description,Amount
2026-09-15,Valid Row,125.50
invalid-date,Invalid Date,50.00
2026-09-17,Invalid Amount,not-a-number
2026-09-18,Another Valid,75.00`;

    const result = parseCSV(csv);

    expect(result.success).toBe(true);
    expect(result.rows).toHaveLength(2);
    expect(result.errors).toHaveLength(2);
    expect(result.errors).toContain('Line 3: Invalid date format: invalid-date');
    expect(result.errors).toContain('Line 4: Invalid amount: not-a-number');
  });

  it('returns failure when no valid rows parsed', () => {
    const csv = `Date,Description,Amount
invalid-date,Invalid,not-a-number`;

    const result = parseCSV(csv);

    expect(result.success).toBe(false);
    expect(result.errors!.length).toBeGreaterThan(0);
  });

  it('handles empty CSV', () => {
    const result = parseCSV('');

    expect(result.success).toBe(false);
    expect(result.errors).toContain('CSV must have at least a header row and one data row');
  });

  it('handles CSV with only header', () => {
    const csv = `Date,Description,Amount`;

    const result = parseCSV(csv);

    expect(result.success).toBe(false);
    expect(result.errors).toContain('CSV must have at least a header row and one data row');
  });

  it('uses custom column mapping', () => {
    const csv = `Transaction Date,Merchant,Debit
2026-09-15,Pick n Pay,125.50`;

    const result = parseCSV(csv, {
      columnMapping: {
        date: 'Transaction Date',
        description: 'Merchant',
        amount: 'Debit',
      },
    });

    expect(result.success).toBe(true);
    expect(result.rows![0]).toEqual({
      date: '2026-09-15',
      description: 'Pick n Pay',
      amount: 12550,
      payee: undefined,
    });
  });

  it('handles amounts with no decimal part', () => {
    const csv = `Date,Description,Amount
2026-09-15,Grocery Store,125`;

    const result = parseCSV(csv);

    expect(result.success).toBe(true);
    expect(result.rows![0].amount).toBe(12500);
  });

  it('rounds cents correctly', () => {
    const csv = `Date,Description,Amount
2026-09-15,Test,10.999`;

    const result = parseCSV(csv);

    expect(result.success).toBe(true);
    expect(result.rows![0].amount).toBe(1100);
  });
});

describe('parseCSV — signs survive parsing', () => {
  it('reports debits and credits with opposite signs', () => {
    const csv = [
      'Date,Description,Amount',
      '2026-09-15,Pick n Pay,-125.50',
      '2026-09-25,Salary ACME,30000.00',
      '2026-09-26,Shell,(85.00)',
    ].join('\n');

    const result = parseCSV(csv);

    expect(result.success).toBe(true);
    expect(result.rows?.map((row) => row.amount)).toEqual([-12550, 3000000, -8500]);
  });

  it('keeps the sign through currency symbols and thousands separators', () => {
    const csv = ['Date,Description,Amount', '2026-09-15,Big spend,"-R 1 234,56"'].join('\n');

    const result = parseCSV(csv);

    expect(result.success).toBe(true);
    expect(result.rows?.[0].amount).toBe(-123456);
  });
});

describe('parseCSV — where the bank puts the sign', () => {
  it.each([
    ['minus before the symbol', '"-R 1 234,56"', -123456],
    ['minus after the symbol', '"R -1 234,56"', -123456],
    ['trailing minus', '"1 234,56-"', -123456],
    ['brackets', '"(R 1 234,56)"', -123456],
    ['no sign at all', '"R 1 234,56"', 123456],
  ])('reads %s', (_label, amountField, expected) => {
    const csv = ['Date,Description,Amount', `2026-09-15,Row,${amountField}`].join('\n');

    const result = parseCSV(csv);

    expect(result.success).toBe(true);
    expect(result.rows?.[0].amount).toBe(expected);
  });

  it('does not treat a hyphen inside the digits as a sign', () => {
    // The hyphen is inside the number, so it is not a sign: the parser strips it
    // and reads the row as positive. Were sign detection loosened to a bare
    // `includes('-')`, this would come back negative.
    const csv = ['Date,Description,Amount', '2026-09-15,Row,"12-34.56"'].join('\n');

    const result = parseCSV(csv);

    expect(result.rows?.[0].amount).toBe(123456);
  });
});

describe('parseCSV — brackets on either side of the currency symbol', () => {
  it.each([
    ['brackets outside the symbol', '"R (50.00)"', -5000],
    ['brackets inside the symbol', '"(R 50.00)"', -5000],
    ['brackets, no symbol', '"(50.00)"', -5000],
    ['brackets outside, with thousands', '"R (1 234,56)"', -123456],
  ])('reads %s as negative', (_label, amountField, expected) => {
    const csv = ['Date,Description,Amount', `2026-09-15,Row,${amountField}`].join('\n');

    const result = parseCSV(csv);

    expect(result.success).toBe(true);
    expect(result.rows?.[0].amount).toBe(expected);
  });
});
