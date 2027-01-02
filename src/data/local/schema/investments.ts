import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';

/**
 * What the household OWNS, alongside what it spends (envelopes) and what it
 * owes (debts): TFSAs, unit trusts and ETFs, shares including offshore,
 * crypto, and property.
 *
 * `investment_accounts` is IDENTITY ONLY — what the account is, never what it
 * is worth. The value lives in `investment_valuations`, one row per statement.
 *
 * A single `currentValueCents` column here would have been smaller, and is the
 * mistake `envelope_contributions` exists to undo: storing a balance that
 * should be derived is how `envelopes.allocated_cents` came to be read as
 * "saved", which completed Baby Step 1 the moment someone typed a number into
 * an allocation field. So an account's current value is derived from its
 * newest valuation, the same way period spend and fund balances already are.
 *
 * Keeping the series also keeps the only question worth asking of an
 * investment answerable — "is this growing?" — which a single overwritten
 * value cannot answer, and cannot be recovered to answer later.
 */
export const investmentAccounts = sqliteTable(
  'investment_accounts',
  {
    id: text('id').primaryKey(),
    householdId: text('household_id').notNull(),
    name: text('name').notNull(),
    /**
     * 'tfsa' | 'unit_trust' | 'shares' | 'crypto' | 'property' | 'retirement'
     * | 'other' — see `InvestmentAccountType`.
     *
     * Stored as free text rather than a constrained column on purpose: a newer
     * client inventing a type must not have its ops rejected outright by an
     * older server, which surfaces as a hard sync failure rather than one
     * degraded row. The app validates what it writes.
     */
    accountType: text('account_type').notNull(),
    /** Who holds it — "Satrix", "EasyEquities". Free text, optional. */
    institution: text('institution'),
    isArchived: integer('is_archived', { mode: 'boolean' }).notNull().default(false),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    deletedAt: text('deleted_at'),
  },
  (t) => ({
    householdIdx: index('investment_accounts_household_idx').on(t.householdId),
  }),
);

/**
 * One statement: what an account was WORTH on a date, and how much had been
 * put into it by then.
 *
 * `contributedCents` is cumulative AS AT `asOfDate`, not the delta since the
 * previous valuation, because that is the shape a statement arrives in — it
 * states the balance and the total contributed to date. Storing deltas would
 * force the app to reconstruct the running total, and one missed statement
 * would then understate contributions forever after.
 *
 *   growthCents = valueCents - contributedCents
 */
export const investmentValuations = sqliteTable(
  'investment_valuations',
  {
    id: text('id').primaryKey(),
    householdId: text('household_id').notNull(),
    investmentAccountId: text('investment_account_id').notNull(),
    valueCents: integer('value_cents').notNull(),
    contributedCents: integer('contributed_cents').notNull().default(0),
    /** ISO date (YYYY-MM-DD) the statement was drawn. */
    asOfDate: text('as_of_date').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    deletedAt: text('deleted_at'),
  },
  (t) => ({
    householdAccountIdx: index('investment_valuations_household_account_idx').on(
      t.householdId,
      t.investmentAccountId,
    ),
  }),
);
