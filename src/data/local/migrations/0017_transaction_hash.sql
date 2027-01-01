-- 0017_transaction_hash.sql
--
-- `transactions.transaction_hash` — a content hash (date + amount + payee) used
-- by ImportCSVUseCase to make a CSV import idempotent: re-importing the same
-- statement skips rows whose hash is already present instead of duplicating
-- every transaction in it.
--
-- Renumbered from 0015 on merge: this branch was cut before master added
-- 0015_oplog_applied_and_tx_envelope_idx and 0016_envelope_contributions, and
-- two migrations cannot share an index in a journal-ordered chain.
--
-- Nullable with no backfill, deliberately: every transaction that predates CSV
-- import has no statement row to hash, and the import only ever looks for
-- hashes it has just computed, so NULL is the correct "not from an import"
-- value rather than a gap to fill.
--> statement-breakpoint
ALTER TABLE `transactions` ADD `transaction_hash` text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `transactions_hash_idx` ON `transactions` (`household_id`,`transaction_hash`);
