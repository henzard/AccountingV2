-- 0018_investments.sql
-- What the household OWNS, alongside what it spends (envelopes) and what it
-- owes (debts): TFSAs, unit trusts and ETFs, shares including offshore,
-- crypto, and property.
--
-- TWO tables, because value is DERIVED, not stored. `investment_accounts` is
-- identity only — what the account IS. `investment_valuations` is the value
-- series — what it was WORTH on a date, and how much had been put in by then.
--
-- A single `current_value_cents` column on the account would have been
-- smaller, and is the mistake migration 0016 exists to undo: storing a balance
-- that should be derived is how `envelopes.allocated_cents` came to be read as
-- "saved", which completed Baby Step 1 the moment someone typed a number into
-- an allocation field. An account's current value is therefore its newest
-- valuation, derived exactly as period spend and fund balances already are:
--
--   current_value_cents = (latest valuation by as_of_date).value_cents
--   growth_cents        = value_cents - contributed_cents
--
-- `contributed_cents` is cumulative AS AT that date, not the delta since the
-- previous valuation, because that is the shape a statement arrives in: it
-- states the balance and the total contributed to date. Storing deltas would
-- force the app to reconstruct the running total, and one missed statement
-- would understate contributions forever after.
--
-- SERVER FIRST. Supabase migration 0024 MUST be applied before a client
-- carrying this migration ships. Until it is, every investment op is rejected
-- by `private.apply_one_op` with `unsupported` (the tables are not in its
-- allowlist), so investments would stay device-local and never replicate.
--
-- An older client that has NOT run this migration is safe: `SyncEngine.applyOne`
-- skips ops for a table it does not have rather than throwing, so a partner on
-- a newer build cannot pull-block it (REG-1 / VAL2-0). Those skipped rows do
-- NOT arrive retroactively when that device updates, though — the cursor has
-- already advanced past them — so they land only on a restore/re-pull from 0.
--
-- No backfill: nothing to backfill. There is no prior representation of an
-- investment anywhere in the schema.
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `investment_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`household_id` text NOT NULL,
	`name` text NOT NULL,
	`account_type` text NOT NULL,
	`institution` text,
	`is_archived` integer DEFAULT false NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`deleted_at` text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `investment_accounts_household_idx` ON `investment_accounts` (`household_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `investment_valuations` (
	`id` text PRIMARY KEY NOT NULL,
	`household_id` text NOT NULL,
	`investment_account_id` text NOT NULL,
	`value_cents` integer NOT NULL,
	`contributed_cents` integer DEFAULT 0 NOT NULL,
	`as_of_date` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`deleted_at` text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `investment_valuations_household_account_idx` ON `investment_valuations` (`household_id`,`investment_account_id`);
