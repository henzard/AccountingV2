import { openMigratedDb } from './harness/openMigratedDb';

/**
 * 0017_transaction_hash must actually reach the device.
 *
 * The regression this guards is the one this branch shipped with: the migration
 * file existed but was never added to `meta/_journal.json` or `migrations.js`,
 * which are what `src/data/local/db.ts` applies. The column was therefore never
 * created, while `schema/transactions.ts` declared it — and
 * `DrizzleTransactionRepository` reads with a bare `.select()`, which drizzle
 * expands to every declared column. Every transaction read on every existing
 * install would have failed with `no such column: transaction_hash`.
 *
 * Asserting the applied schema (rather than the presence of the .sql file) is
 * the point: only the journal-driven path proves registration.
 */
describe('0017_transaction_hash', () => {
  it('creates transactions.transaction_hash when the migration chain is applied', () => {
    const db = openMigratedDb();
    try {
      const columns = db.prepare('PRAGMA table_info(transactions)').all() as Array<{
        name: string;
        type: string;
        notnull: number;
      }>;
      const hash = columns.find((column) => column.name === 'transaction_hash');

      expect(hash).toBeDefined();
      expect(hash?.type.toUpperCase()).toBe('TEXT');
      // Nullable: transactions predating CSV import have no statement row to hash.
      expect(hash?.notnull).toBe(0);
    } finally {
      db.close();
    }
  });

  it('creates the duplicate-lookup index the import relies on', () => {
    const db = openMigratedDb();
    try {
      const indexes = db.prepare('PRAGMA index_list(transactions)').all() as Array<{
        name: string;
      }>;
      expect(indexes.map((index) => index.name)).toContain('transactions_hash_idx');

      const indexed = db.prepare('PRAGMA index_info(transactions_hash_idx)').all() as Array<{
        name: string;
      }>;
      expect(indexed.map((column) => column.name)).toEqual(['household_id', 'transaction_hash']);
    } finally {
      db.close();
    }
  });

  it('accepts a row carrying a hash, and one without', () => {
    const db = openMigratedDb();
    try {
      db.prepare(
        `INSERT INTO households (id, name, payday_day, created_at, updated_at)
         VALUES ('hh-1', 'H', 25, '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO envelopes
           (id, household_id, name, allocated_cents, envelope_type, is_savings_locked,
            is_archived, period_start, created_at, updated_at)
         VALUES ('env-1', 'hh-1', 'Food', 0, 'spending', 0, 0, '2027-01-01',
                 '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')`,
      ).run();

      const insert = db.prepare(
        `INSERT INTO transactions
           (id, household_id, envelope_id, amount_cents, description, transaction_date,
            is_business_expense, transaction_hash, created_at, updated_at)
         VALUES (?, 'hh-1', 'env-1', 1000, 'x', '2027-01-01', 0, ?,
                 '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')`,
      );
      expect(() => insert.run('tx-imported', 'abc123')).not.toThrow();
      expect(() => insert.run('tx-manual', null)).not.toThrow();
    } finally {
      db.close();
    }
  });
});
