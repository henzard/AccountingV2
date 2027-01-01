import { randomUUID } from 'expo-crypto';
import type { ExpoSQLiteDatabase } from 'drizzle-orm/expo-sqlite';
import { eq, and, inArray } from 'drizzle-orm';
import type * as schema from '../../data/local/schema';
import { transactions, envelopes } from '../../data/local/schema';
import { AuditLogger } from '../../data/audit/AuditLogger';
import { resolveSyncedRepo, resolveSyncedRepoCtx } from '../shared/syncWrite';
import type { SyncWriteDeps } from '../shared/syncWrite';
import type { Result } from '../shared/types';
import { createSuccess, createFailure } from '../shared/types';
import { logger } from '../../infrastructure/logging/Logger';
import { createTransactionHash } from './transactionHash';
import type { MoneyKind } from './moneyDirection';

export interface CSVTransactionRow {
  date: string; // YYYY-MM-DD
  description: string;
  /**
   * SIGNED cents, exactly as the statement wrote them. What the sign MEANS is
   * the statement's convention, not this field's — see `amountConvention`.
   */
  amount: number;
  payee?: string;
}

/**
 * Which sign a statement uses for money LEAVING the account.
 *
 * Banks disagree, and guessing wrong silently inverts an entire import, so this
 * is explicit rather than detected. 'debits-negative' is the common export
 * format (a purchase is -50.00, a salary +30000.00) and the default.
 */
export type AmountConvention = 'debits-negative' | 'debits-positive';

export interface ImportCSVInput {
  householdId: string;
  envelopeId: string; // Default envelope for uncategorized SPENDING
  rows: CSVTransactionRow[];
  /**
   * Where money coming IN lands when no keyword maps the row to a spending
   * envelope — a salary, a transfer in, an interest credit. Must be an
   * `income`-type envelope.
   *
   * Optional only so a statement of pure spending needs no income envelope. A
   * credit row with nothing to put it in is reported as a per-row error rather
   * than being booked as spending or silently dropped.
   */
  incomeEnvelopeId?: string;
  /** Defaults to 'debits-negative'. */
  amountConvention?: AmountConvention;
  /**
   * Optional mapping: keyword -> envelopeId
   * e.g., { "groceries": "env-123", "fuel": "env-456" }
   */
  keywordMapping?: Record<string, string>;
}

export interface ImportCSVResult {
  imported: number;
  skipped: number; // Duplicates
  errors: Array<{ row: number; reason: string }>;
  /** Of `imported`: rows booked as money IN on the income envelope. */
  income: number;
  /** Of `imported`: credits booked as refunds against a spending envelope. */
  refunds: number;
}

/**
 * Imports a batch of transactions from CSV data.
 *
 * A statement contains money going both ways, so this imports both, mapping
 * each row onto the three kinds `moneyDirection` already defines:
 *
 *  - a DEBIT becomes a 'spend' row on the matched (or default) spending
 *    envelope;
 *  - a CREDIT whose text matches a keyword mapping becomes a 'refund' — a
 *    negative amount on that spending envelope, which nets its spent total down
 *    (a returned purchase belongs against the budget it came out of);
 *  - any other CREDIT becomes 'income' — a positive amount on the income
 *    envelope, which no spent total ever counts.
 *
 * Features:
 * - Deduplication via hash (date + amount + payee)
 * - Keyword-based envelope mapping
 * - Batch insert with oplog writes
 * - Atomic: all-or-nothing per transaction
 */
export class ImportCSVUseCase {
  constructor(
    private readonly db: ExpoSQLiteDatabase<typeof schema>,
    private readonly audit: AuditLogger,
    private readonly input: ImportCSVInput,
    private readonly deps: SyncWriteDeps = {},
  ) {}

  async execute(): Promise<Result<ImportCSVResult>> {
    const result: ImportCSVResult = {
      imported: 0,
      skipped: 0,
      errors: [],
      income: 0,
      refunds: 0,
    };

    if (this.input.rows.length === 0) {
      return createSuccess(result);
    }

    // 1. Validate target envelope exists and is not an income envelope
    const targetEnvelope = await this.validateTargetEnvelope(this.input.envelopeId);
    if (!targetEnvelope.success) {
      return targetEnvelope;
    }

    // 2. If keyword mapping provided, validate all mapped envelopes exist
    const mappedEnvelopeIds = this.input.keywordMapping
      ? Object.values(this.input.keywordMapping)
      : [];

    if (mappedEnvelopeIds.length > 0) {
      const validationResult = await this.validateMappedEnvelopes(mappedEnvelopeIds);
      if (!validationResult.success) {
        return validationResult;
      }
    }

    // 2b. If an income envelope was named, it must exist, be income-typed, and
    // be usable — validated up front so a statement full of credits fails once
    // with a clear reason instead of once per row.
    if (this.input.incomeEnvelopeId !== undefined) {
      const incomeResult = await this.validateIncomeEnvelope(this.input.incomeEnvelopeId);
      if (!incomeResult.success) {
        return incomeResult;
      }
    }

    // 3. Compute hashes for all rows to check for duplicates
    const rowsWithHashes = this.input.rows.map((row, idx) => ({
      ...row,
      rowIndex: idx,
      hash: createTransactionHash(row.date, row.amount, row.payee || row.description),
    }));

    const hashes = rowsWithHashes.map((r) => r.hash);

    // 4. Query existing transactions with these hashes
    const existingHashes = await this.findExistingHashes(hashes);
    const existingHashSet = new Set(existingHashes);

    // 5. Process each row
    for (const rowData of rowsWithHashes) {
      // Skip duplicates
      if (existingHashSet.has(rowData.hash)) {
        result.skipped++;
        continue;
      }

      // Which way is the money going, and where does it belong?
      const target = this.resolveRowTarget(rowData);
      if (!target.ok) {
        result.errors.push({ row: rowData.rowIndex + 1, reason: target.reason });
        continue;
      }

      // Insert transaction
      try {
        await this.insertTransaction({
          envelopeId: target.envelopeId,
          amountCents: target.amountCents,
          payee: rowData.payee || null,
          description: rowData.description,
          transactionDate: rowData.date,
          transactionHash: rowData.hash,
        });
        result.imported++;
        if (target.kind === 'income') result.income++;
        if (target.kind === 'refund') result.refunds++;
      } catch (err) {
        logger.error('ImportCSVUseCase: failed to insert transaction', err, {
          row: rowData.rowIndex + 1,
          hash: rowData.hash,
        });
        result.errors.push({
          row: rowData.rowIndex + 1,
          reason: err instanceof Error ? err.message : 'Unknown error',
        });
      }
    }

    return createSuccess(result);
  }

  private async validateTargetEnvelope(envelopeId: string): Promise<Result<ImportCSVResult>> {
    const [targetEnvelope] = await this.db
      .select()
      .from(envelopes)
      .where(and(eq(envelopes.id, envelopeId), eq(envelopes.householdId, this.input.householdId)))
      .limit(1);

    if (!targetEnvelope) {
      return createFailure({
        code: 'ENVELOPE_NOT_FOUND',
        message: `Target envelope ${envelopeId} does not exist`,
      });
    }

    if (targetEnvelope.envelopeType === 'income') {
      return createFailure({
        code: 'INVALID_ENVELOPE_TYPE',
        message: 'Cannot import spending against an income envelope',
      });
    }

    // Same rule CreateTransactionUseCase applies. An archived or deleted
    // envelope is skipped by the envelope summary (moneyDirection.ts), so a row
    // imported into one would be money the app never shows again.
    if (targetEnvelope.isArchived || targetEnvelope.deletedAt) {
      return createFailure({
        code: 'ENVELOPE_ARCHIVED',
        message: `Target envelope ${envelopeId} is archived or deleted`,
      });
    }

    return createSuccess({ imported: 0, skipped: 0, errors: [], income: 0, refunds: 0 });
  }

  private async validateIncomeEnvelope(envelopeId: string): Promise<Result<ImportCSVResult>> {
    const [incomeEnvelope] = await this.db
      .select()
      .from(envelopes)
      .where(and(eq(envelopes.id, envelopeId), eq(envelopes.householdId, this.input.householdId)))
      .limit(1);

    if (!incomeEnvelope) {
      return createFailure({
        code: 'ENVELOPE_NOT_FOUND',
        message: `Income envelope ${envelopeId} does not exist`,
      });
    }

    if (incomeEnvelope.envelopeType !== 'income') {
      return createFailure({
        code: 'INVALID_ENVELOPE_TYPE',
        message: `Envelope ${envelopeId} is not an income envelope, so money received cannot be imported into it`,
      });
    }

    if (incomeEnvelope.isArchived || incomeEnvelope.deletedAt) {
      return createFailure({
        code: 'ENVELOPE_ARCHIVED',
        message: `Income envelope ${envelopeId} is archived or deleted`,
      });
    }

    return createSuccess({ imported: 0, skipped: 0, errors: [], income: 0, refunds: 0 });
  }

  private async validateMappedEnvelopes(envelopeIds: string[]): Promise<Result<ImportCSVResult>> {
    const found = await this.db
      .select({
        id: envelopes.id,
        envelopeType: envelopes.envelopeType,
        isArchived: envelopes.isArchived,
        deletedAt: envelopes.deletedAt,
      })
      .from(envelopes)
      .where(
        and(inArray(envelopes.id, envelopeIds), eq(envelopes.householdId, this.input.householdId)),
      );

    const foundIds = new Set(found.map((e) => e.id));
    const missingIds = envelopeIds.filter((id) => !foundIds.has(id));

    if (missingIds.length > 0) {
      return createFailure({
        code: 'ENVELOPE_NOT_FOUND',
        message: `Mapped envelopes not found: ${missingIds.join(', ')}`,
      });
    }

    const incomeEnvelopes = found.filter((e) => e.envelopeType === 'income');
    if (incomeEnvelopes.length > 0) {
      return createFailure({
        code: 'INVALID_ENVELOPE_TYPE',
        message: `Cannot map to income envelopes: ${incomeEnvelopes.map((e) => e.id).join(', ')}`,
      });
    }

    const unusable = found.filter((e) => e.isArchived || e.deletedAt);
    if (unusable.length > 0) {
      return createFailure({
        code: 'ENVELOPE_ARCHIVED',
        message: `Cannot map to archived or deleted envelopes: ${unusable.map((e) => e.id).join(', ')}`,
      });
    }

    return createSuccess({ imported: 0, skipped: 0, errors: [], income: 0, refunds: 0 });
  }

  private async findExistingHashes(hashes: string[]): Promise<string[]> {
    if (hashes.length === 0) return [];

    const rows = await this.db
      .select({ transactionHash: transactions.transactionHash })
      .from(transactions)
      .where(
        and(
          eq(transactions.householdId, this.input.householdId),
          inArray(transactions.transactionHash, hashes),
        ),
      );

    return rows.map((r) => r.transactionHash).filter((h): h is string => h !== null);
  }

  /**
   * Whether a keyword matched is not cosmetic: it is what separates a refund of
   * a known purchase (money back into that spending envelope) from income with
   * no home (money in, to the income envelope).
   */
  private matchEnvelope(row: CSVTransactionRow & { hash: string }): {
    envelopeId: string;
    matched: boolean;
  } {
    if (!this.input.keywordMapping) {
      return { envelopeId: this.input.envelopeId, matched: false };
    }

    const searchText = `${row.description} ${row.payee || ''}`.toLowerCase();

    for (const [keyword, envelopeId] of Object.entries(this.input.keywordMapping)) {
      if (searchText.includes(keyword.toLowerCase())) {
        return { envelopeId, matched: true };
      }
    }

    return { envelopeId: this.input.envelopeId, matched: false };
  }

  /**
   * Normalises the statement's sign to "cents leaving the account": positive is
   * money OUT whichever convention the statement uses, so every decision below
   * reads the same way.
   */
  private toOutflowCents(amountCents: number): number {
    const convention = this.input.amountConvention ?? 'debits-negative';
    return convention === 'debits-negative' ? -amountCents : amountCents;
  }

  /**
   * Where a row goes and with what sign, or why it cannot be imported.
   *
   * The returned `amountCents` is in the app's own convention (positive spend,
   * negative refund, positive income on an income envelope) — the convention
   * `classifyMoney` reads — NOT the statement's.
   */
  private resolveRowTarget(
    row: CSVTransactionRow & { hash: string },
  ):
    | { ok: true; envelopeId: string; amountCents: number; kind: MoneyKind }
    | { ok: false; reason: string } {
    const outflowCents = this.toOutflowCents(row.amount);

    if (outflowCents === 0) {
      return { ok: false, reason: 'Amount must not be zero' };
    }

    const match = this.matchEnvelope(row);

    // Money OUT: ordinary spending against the matched or default envelope.
    if (outflowCents > 0) {
      return { ok: true, envelopeId: match.envelopeId, amountCents: outflowCents, kind: 'spend' };
    }

    // Money IN, and a keyword ties it to a spending envelope: a refund. Stored
    // negative so it nets that envelope's spent total down.
    if (match.matched) {
      return { ok: true, envelopeId: match.envelopeId, amountCents: outflowCents, kind: 'refund' };
    }

    // Money IN with nothing to tie it to: income. Positive on the income
    // envelope, where no spent total will ever count it.
    if (this.input.incomeEnvelopeId === undefined) {
      return {
        ok: false,
        reason:
          'Money received, but no income envelope was given to import it into. ' +
          'Choose an income envelope, or map this row to a spending envelope to treat it as a refund.',
      };
    }

    return {
      ok: true,
      envelopeId: this.input.incomeEnvelopeId,
      amountCents: -outflowCents,
      kind: 'income',
    };
  }

  private async insertTransaction(data: {
    envelopeId: string;
    amountCents: number;
    payee: string | null;
    description: string;
    transactionDate: string;
    transactionHash: string;
  }): Promise<void> {
    const now = new Date().toISOString();
    const id = randomUUID();

    const row: Record<string, unknown> = {
      id,
      household_id: this.input.householdId,
      envelope_id: data.envelopeId,
      amount_cents: data.amountCents,
      payee: data.payee,
      description: data.description,
      transaction_date: data.transactionDate,
      transaction_hash: data.transactionHash,
      is_business_expense: 0,
      spending_trigger_note: null,
      slip_id: null,
      created_at: now,
      updated_at: now,
    };

    const repo = resolveSyncedRepo(this.db, 'transactions', this.deps);
    repo.insert(row, resolveSyncedRepoCtx(this.deps));

    // Best-effort audit logging (same pattern as CreateTransactionUseCase)
    try {
      await this.audit.log({
        householdId: this.input.householdId,
        entityType: 'transaction',
        entityId: id,
        action: 'create',
        previousValue: null,
        newValue: {
          id,
          envelopeId: data.envelopeId,
          amountCents: data.amountCents,
          payee: data.payee,
          transactionDate: data.transactionDate,
          source: 'csv_import',
        },
      });
    } catch (err) {
      logger.error('ImportCSVUseCase: audit.log failed after ledger commit', err, {
        transactionId: id,
        householdId: this.input.householdId,
      });
    }
  }
}
