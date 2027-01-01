import { parseCSV } from '../parseCSV';

/**
 * Five defects that reached master with the CSV import, each of which either
 * rejected valid statement rows or imported the wrong amount without an error.
 */

const csv = (...rows: string[]) => ['Date,Description,Amount', ...rows].join('\n');

describe('parseCSV — explicit date formats', () => {
  it('accepts days 1-12 when DD/MM/YYYY is stated', () => {
    // The regression: requiring day > 12 to take the DD/MM branch, while the
    // MM/DD fallback was gated on the format, rejected every date in the first
    // twelve days of a month — and DD/MM/YYYY is the standard local format.
    const result = parseCSV(csv('05/09/2026,Row,-10.00'), { dateFormat: 'DD/MM/YYYY' });

    expect(result.success).toBe(true);
    expect(result.rows?.[0].date).toBe('2026-09-05');
  });

  it.each([
    ['01/02/2026', '2026-02-01'],
    ['12/12/2026', '2026-12-12'],
    ['25/09/2026', '2026-09-25'],
  ])('reads %s as %s under DD/MM/YYYY', (input, expected) => {
    const result = parseCSV(csv(`${input},Row,-10.00`), { dateFormat: 'DD/MM/YYYY' });
    expect(result.rows?.[0].date).toBe(expected);
  });

  it('still reads an unambiguous day as DD/MM under auto-detection', () => {
    const result = parseCSV(csv('25/09/2026,Row,-10.00'));
    expect(result.rows?.[0].date).toBe('2026-09-25');
  });

  it('reads an ambiguous day as MM/DD under auto-detection, as before', () => {
    const result = parseCSV(csv('05/09/2026,Row,-10.00'));
    expect(result.rows?.[0].date).toBe('2026-05-09');
  });

  it('honours an explicit MM/DD/YYYY', () => {
    const result = parseCSV(csv('05/09/2026,Row,-10.00'), { dateFormat: 'MM/DD/YYYY' });
    expect(result.rows?.[0].date).toBe('2026-05-09');
  });
});

describe('parseCSV — impossible dates', () => {
  it.each(['2026-02-30', '2026-13-40', '2026-00-10', '2026-04-31', '2027-02-29'])(
    'rejects %s',
    (date) => {
      const result = parseCSV(csv(`${date},Row,-10.00`));

      expect(result.success).toBe(false);
      expect(result.errors?.[0]).toContain('Invalid date');
    },
  );

  it('accepts a real leap day', () => {
    const result = parseCSV(csv('2028-02-29,Row,-10.00'));
    expect(result.rows?.[0].date).toBe('2028-02-29');
  });

  it('rejects an impossible slash date too', () => {
    const result = parseCSV(csv('31/02/2026,Row,-10.00'), { dateFormat: 'DD/MM/YYYY' });
    expect(result.success).toBe(false);
  });
});

describe('parseCSV — explicit separators are not overridden', () => {
  it('keeps an explicit decimal comma on a single-digit fraction', () => {
    // "12,5" with a stated decimal comma took the lone-comma branch, which
    // decided the comma grouped thousands: R12.50 imported as R125.00.
    const result = parseCSV(csv('2026-09-15,Row,"12,5"'), { decimalSeparator: ',' });

    expect(result.success).toBe(true);
    expect(result.rows?.[0].amount).toBe(1250);
  });

  it.each([
    ['"12,5"', 1250],
    ['"12,50"', 1250],
    ['"1.234,56"', 123456],
    ['"1 234,56"', 123456],
  ])('reads %s as %d cents with an explicit decimal comma', (amount, expected) => {
    const result = parseCSV(csv(`2026-09-15,Row,${amount}`), { decimalSeparator: ',' });
    expect(result.rows?.[0].amount).toBe(expected);
  });

  it('keeps an explicit decimal period', () => {
    const result = parseCSV(csv('2026-09-15,Row,"12.5"'), { decimalSeparator: '.' });
    expect(result.rows?.[0].amount).toBe(1250);
  });
});

describe('parseCSV — malformed amounts', () => {
  it.each(['12.50oops', 'oops', '1.2.3.4abc', '--', 'R'])('rejects %s', (amount) => {
    const result = parseCSV(csv(`2026-09-15,Row,"${amount}"`));

    expect(result.success).toBe(false);
    expect(result.errors?.[0]).toContain('Invalid amount');
  });

  it('still accepts the formats it should', () => {
    const result = parseCSV(
      csv(
        '2026-09-15,A,-12.50',
        '2026-09-16,B,"R 1 234,56"',
        '2026-09-17,C,"1,234.56"',
        '2026-09-18,D,.5',
      ),
    );

    expect(result.errors).toBeUndefined();
    expect(result.rows?.map((row) => row.amount)).toEqual([-1250, 123456, 123456, 50]);
  });
});

describe('parseCSV — record boundaries', () => {
  it('keeps a newline inside a quoted field in one record', () => {
    // This used to be torn into two rows: one with the description truncated to
    // "Store", one reported as a bad row.
    const result = parseCSV('Date,Description,Amount\n2026-09-15,"Store\nBranch",-12.50');

    expect(result.success).toBe(true);
    expect(result.rows).toHaveLength(1);
    expect(result.rows?.[0].description).toBe('Store\nBranch');
    expect(result.rows?.[0].amount).toBe(-1250);
  });

  it('handles escaped quotes inside a multi-line field', () => {
    const result = parseCSV('Date,Description,Amount\n2026-09-15,"Say ""hi""\nthere",-12.50');

    expect(result.success).toBe(true);
    expect(result.rows?.[0].description).toBe('Say "hi"\nthere');
  });

  it('reports the real source line when blank lines are skipped', () => {
    const result = parseCSV('Date,Description,Amount\n\n2026-09-15,Row,notanumber');

    expect(result.success).toBe(false);
    // The bad row is physically on line 3, not line 2.
    expect(result.errors?.[0]).toContain('Line 3');
  });

  it('counts the lines a multi-line field spans', () => {
    const result = parseCSV(
      [
        'Date,Description,Amount',
        '2026-09-15,"Store',
        'Branch",-12.50',
        '2026-09-16,Bad,nope',
      ].join('\n'),
    );

    // The quoted field covers lines 2-3, so the bad row is line 4.
    expect(result.errors?.[0]).toContain('Line 4');
  });

  it('handles CRLF line endings', () => {
    const result = parseCSV('Date,Description,Amount\r\n2026-09-15,Row,-12.50\r\n');

    expect(result.success).toBe(true);
    expect(result.rows?.[0].amount).toBe(-1250);
  });
});

describe('parseCSV — a leading plus is a sign, not part of the number', () => {
  // The whole-token validation added for "12.50oops" rejected "+12.50" as well,
  // because sign cleanup stripped '(', ')' and '-' but never '+'. Statements
  // that write credits with an explicit plus lost every one of those rows to
  // "Invalid amount".
  it('reads +12.50 as a positive amount', () => {
    const result = parseCSV('date,description,amount\n2026-09-15,Salary,+12.50');
    expect(result.success).toBe(true);
    expect(result.rows?.[0].amount).toBe(1250);
  });

  it('reads a plus with a currency symbol and grouping', () => {
    const result = parseCSV('date,description,amount\n2026-09-15,Salary,"+R 1 234,56"');
    expect(result.success).toBe(true);
    expect(result.rows?.[0].amount).toBe(123456);
  });

  it('still rejects a plus with trailing text', () => {
    const result = parseCSV('date,description,amount\n2026-09-15,Salary,+12.50oops');
    expect(result.success).toBe(false);
    expect(result.errors?.[0]).toContain('Invalid amount');
  });

  it('still rejects a bare plus', () => {
    const result = parseCSV('date,description,amount\n2026-09-15,Salary,+');
    expect(result.success).toBe(false);
  });
});

describe('parseCSV — an explicit separator implies its complement', () => {
  // "1.234" with an explicit comma decimal inferred '.' decimal and ',' grouping;
  // the explicit comma then collided with the inferred grouping, grouping was
  // dropped, and the '.' was never stripped: R1,234.00 became R1.23.
  it('reads 1.234 with an explicit comma decimal as 1234', () => {
    const result = parseCSV('date,description,amount\n2026-09-15,Shop,1.234', {
      decimalSeparator: ',',
    });
    expect(result.success).toBe(true);
    expect(result.rows?.[0].amount).toBe(123400);
  });

  it('reads 12.345 with an explicit comma decimal as 12345', () => {
    const result = parseCSV('date,description,amount\n2026-09-15,Shop,12.345', {
      decimalSeparator: ',',
    });
    expect(result.success).toBe(true);
    expect(result.rows?.[0].amount).toBe(1234500);
  });

  it('honours an explicit period thousands separator', () => {
    const result = parseCSV('date,description,amount\n2026-09-15,Shop,1.234', {
      thousandsSeparator: '.',
    });
    expect(result.success).toBe(true);
    expect(result.rows?.[0].amount).toBe(123400);
  });

  it('still reads a genuine comma decimal', () => {
    const result = parseCSV('date,description,amount\n2026-09-15,Shop,"12,5"', {
      decimalSeparator: ',',
    });
    expect(result.success).toBe(true);
    expect(result.rows?.[0].amount).toBe(1250);
  });

  it('still reads European grouping with an explicit comma decimal', () => {
    const result = parseCSV('date,description,amount\n2026-09-15,Shop,"1.234,56"', {
      decimalSeparator: ',',
    });
    expect(result.success).toBe(true);
    expect(result.rows?.[0].amount).toBe(123456);
  });

  it('leaves space grouping alone, which does not collide', () => {
    const result = parseCSV('date,description,amount\n2026-09-15,Shop,"1 234,56"', {
      decimalSeparator: ',',
    });
    expect(result.success).toBe(true);
    expect(result.rows?.[0].amount).toBe(123456);
  });
});

describe('parseCSV — an unterminated quote rejects the file', () => {
  // The EOF flush accepted a record with the quote still open, so every line
  // after it was absorbed into that field and vanished, with success: true.
  it('rejects a file whose quote is never closed', () => {
    const csv =
      'date,description,amount,payee\n' +
      '2026-09-15,A,-12.50,"Shop\n' +
      '2026-09-16,B,-20.00,Other\n';
    const result = parseCSV(csv);
    expect(result.success).toBe(false);
    expect(result.errors?.[0]).toContain('Unterminated quoted field');
  });

  it('does not silently drop the later rows', () => {
    const csv =
      'date,description,amount,payee\n' +
      '2026-09-15,A,-12.50,"Shop\n' +
      '2026-09-16,B,-20.00,Other\n';
    const result = parseCSV(csv);
    expect(result.rows).toBeUndefined();
  });

  it('still accepts a properly closed multi-line field', () => {
    const csv =
      'date,description,amount,payee\n' +
      '2026-09-15,A,-12.50,"Shop\nBranch"\n' +
      '2026-09-16,B,-20.00,Other\n';
    const result = parseCSV(csv);
    expect(result.success).toBe(true);
    expect(result.rows).toHaveLength(2);
    expect(result.rows?.[0].payee).toBe('Shop\nBranch');
  });

  it('still accepts an escaped quote inside a field', () => {
    const csv = 'date,description,amount,payee\n2026-09-15,A,-12.50,"The ""Big"" Shop"\n';
    const result = parseCSV(csv);
    expect(result.success).toBe(true);
    expect(result.rows?.[0].payee).toBe('The "Big" Shop');
  });
});
