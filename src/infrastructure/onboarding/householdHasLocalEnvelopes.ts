import { and, eq, isNull } from 'drizzle-orm';
import type { EnvelopeBalanceDb } from '../../data/local/balances/EnvelopeBalanceQuery';
import { envelopes } from '../../data/local/schema';

/**
 * Does this household have at least one live envelope in the local database?
 *
 * Used by resolveOnboardingStatus as the "setup already happened" signal:
 * creating a household seeds no envelopes, so the presence of one means
 * somebody got through the onboarding wizard.
 *
 * It lives in its own module, taking the database as an argument, for one
 * reason: the realsql test tier runs on node + better-sqlite3 and cannot load
 * `src/data/local/db` (expo-sqlite). Keeping the query free of that import is
 * what lets tests/realsql/onboardingStatusScope.test.ts evaluate the household
 * predicate against a REAL engine — a mocked drizzle builder returns whatever
 * the test says regardless of the `where` it was handed, so the scoping would
 * otherwise be taken on trust.
 */
export async function householdHasLocalEnvelopes(
  database: EnvelopeBalanceDb,
  householdId: string,
): Promise<boolean> {
  const rows = await database
    .select({ id: envelopes.id })
    .from(envelopes)
    .where(and(eq(envelopes.householdId, householdId), isNull(envelopes.deletedAt)))
    .limit(1);
  return rows.length > 0;
}
