import { drizzle } from 'drizzle-orm/better-sqlite3';
import type Database from 'better-sqlite3';
import { openMigratedDb } from './harness/openMigratedDb';
import type { EnvelopeBalanceDb } from '../../src/data/local/balances/EnvelopeBalanceQuery';
import { householdHasLocalEnvelopes } from '../../src/infrastructure/onboarding/householdHasLocalEnvelopes';

/**
 * Household scoping for the local half of resolveOnboardingStatus, against a
 * REAL migrated SQLite database.
 *
 * Why this tier and not the mocked unit test: a faked drizzle builder returns
 * whatever the test tells it to regardless of the `where` it was handed, so a
 * resolver that dropped the household predicate — or filtered on the wrong
 * column — would pass every mocked test while telling a brand-new household
 * that onboarding was already done, because some OTHER household has
 * envelopes. Only a real engine evaluates the predicate.
 *
 * Soft-deleted rows get the same treatment: an envelope in the local DB with
 * `deleted_at` set is a DELETED envelope, and a household whose only envelopes
 * are deleted has not completed setup.
 */

const NOW = '2026-07-01T00:00:00.000Z';
const PERIOD_START = '2026-07-01';

function seedHousehold(db: Database.Database, id: string): void {
  db.prepare(
    `INSERT INTO households (id, name, payday_day, created_at, updated_at)
     VALUES (?, 'Test Household', 25, ?, ?)`,
  ).run(id, NOW, NOW);
}

function seedEnvelope(
  db: Database.Database,
  envelope: { id: string; householdId: string; deletedAt?: string | null },
): void {
  db.prepare(
    `INSERT INTO envelopes
       (id, household_id, name, allocated_cents, envelope_type,
        is_savings_locked, is_archived, period_start, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, 0, 'spending', 0, 0, ?, ?, ?, ?)`,
  ).run(
    envelope.id,
    envelope.householdId,
    envelope.id,
    PERIOD_START,
    NOW,
    NOW,
    envelope.deletedAt ?? null,
  );
}

describe('householdHasLocalEnvelopes (real SQLite)', () => {
  let raw: Database.Database;
  let db: EnvelopeBalanceDb;

  beforeEach(() => {
    raw = openMigratedDb();
    db = drizzle(raw) as unknown as EnvelopeBalanceDb;
    seedHousehold(raw, 'hh-set-up');
    seedHousehold(raw, 'hh-brand-new');
  });

  afterEach(() => {
    raw.close();
  });

  it('is true for a household that has a live envelope', async () => {
    seedEnvelope(raw, { id: 'env-1', householdId: 'hh-set-up' });

    await expect(householdHasLocalEnvelopes(db, 'hh-set-up')).resolves.toBe(true);
  });

  // The regression that matters: one household's envelopes must never make a
  // different household look set up.
  it('is false for a brand-new household even when another household has envelopes', async () => {
    seedEnvelope(raw, { id: 'env-1', householdId: 'hh-set-up' });

    await expect(householdHasLocalEnvelopes(db, 'hh-brand-new')).resolves.toBe(false);
  });

  it('is false when the household has no envelopes at all', async () => {
    await expect(householdHasLocalEnvelopes(db, 'hh-set-up')).resolves.toBe(false);
  });

  it('ignores soft-deleted envelopes', async () => {
    seedEnvelope(raw, { id: 'env-deleted', householdId: 'hh-set-up', deletedAt: NOW });

    await expect(householdHasLocalEnvelopes(db, 'hh-set-up')).resolves.toBe(false);
  });

  it('is true when a household has both a deleted and a live envelope', async () => {
    seedEnvelope(raw, { id: 'env-deleted', householdId: 'hh-set-up', deletedAt: NOW });
    seedEnvelope(raw, { id: 'env-live', householdId: 'hh-set-up' });

    await expect(householdHasLocalEnvelopes(db, 'hh-set-up')).resolves.toBe(true);
  });
});
