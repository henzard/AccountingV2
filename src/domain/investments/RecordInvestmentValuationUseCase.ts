import { randomUUID } from 'expo-crypto';
import { format } from 'date-fns';
import type { ExpoSQLiteDatabase } from 'drizzle-orm/expo-sqlite';
import type * as schema from '../../data/local/schema';
import type { AuditLogger } from '../../data/audit/AuditLogger';
import { DrizzleInvestmentRepository } from '../../data/repositories/DrizzleInvestmentRepository';
import { resolveSyncedRepo, resolveSyncedRepoCtx } from '../shared/syncWrite';
import type { SyncWriteDeps } from '../shared/syncWrite';
import type { Result } from '../shared/types';
import { createSuccess, createFailure } from '../shared/types';
import { bestEffortAudit } from '../shared/bestEffortAudit';
import type { InvestmentValuationEntity } from './InvestmentEntity';

export interface RecordInvestmentValuationInput {
  householdId: string;
  investmentAccountId: string;
  valueCents: number;
  /** Cumulative contributions AS AT `asOfDate`, as the statement reports them. */
  contributedCents: number;
  asOfDate: string; // YYYY-MM-DD
}

export class RecordInvestmentValuationUseCase {
  private readonly repo: DrizzleInvestmentRepository;

  constructor(
    private readonly db: ExpoSQLiteDatabase<typeof schema>,
    private readonly audit: AuditLogger,
    private readonly input: RecordInvestmentValuationInput,
    private readonly deps: SyncWriteDeps = {},
    repo?: DrizzleInvestmentRepository,
  ) {
    this.repo = repo ?? new DrizzleInvestmentRepository(db);
  }

  async execute(): Promise<Result<InvestmentValuationEntity>> {
    // Zero is allowed for both: a holding really can be worth nothing, and a
    // statement can predate the first contribution. Negative is not -- it would
    // flow straight into the portfolio total as a phantom debt.
    if (!Number.isSafeInteger(this.input.valueCents) || this.input.valueCents < 0) {
      return createFailure({
        code: 'INVALID_VALUE',
        message: 'Value must be a whole number of cents, zero or more',
      });
    }
    if (!Number.isSafeInteger(this.input.contributedCents) || this.input.contributedCents < 0) {
      return createFailure({
        code: 'INVALID_CONTRIBUTED',
        message: 'Contributions must be a whole number of cents, zero or more',
      });
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(this.input.asOfDate)) {
      return createFailure({ code: 'INVALID_DATE', message: 'Statement date must be YYYY-MM-DD' });
    }
    // Local calendar date, matching how the screen stamps it. A UTC date would
    // reject a statement entered tonight between 00:00 and 02:00 SAST.
    if (this.input.asOfDate > format(new Date(), 'yyyy-MM-dd')) {
      return createFailure({
        code: 'FUTURE_DATE',
        message: 'Statement date cannot be in the future',
      });
    }

    const account = await this.repo.findAccountById(
      this.input.investmentAccountId,
      this.input.householdId,
    );
    if (account === null) {
      // Belt and braces: the server has no foreign key (ops replay in arbitrary
      // order), so this is the only place a typo'd account id is caught.
      return createFailure({
        code: 'UNKNOWN_ACCOUNT',
        message: 'That investment no longer exists',
      });
    }

    // A statement for a date that already has one is ALLOWED, and is how a
    // correction works: `latestValuation` breaks the tie on createdAt, so the
    // figure entered later wins, on every device, without the user having to
    // delete anything first.
    const now = new Date().toISOString();
    const id = randomUUID();

    const valuation: InvestmentValuationEntity = {
      id,
      householdId: this.input.householdId,
      investmentAccountId: this.input.investmentAccountId,
      valueCents: this.input.valueCents,
      contributedCents: this.input.contributedCents,
      asOfDate: this.input.asOfDate,
      createdAt: now,
      updatedAt: now,
    };

    const row: Record<string, unknown> = {
      id: valuation.id,
      household_id: valuation.householdId,
      investment_account_id: valuation.investmentAccountId,
      value_cents: valuation.valueCents,
      contributed_cents: valuation.contributedCents,
      as_of_date: valuation.asOfDate,
      created_at: valuation.createdAt,
      updated_at: valuation.updatedAt,
    };

    const syncedRepo = resolveSyncedRepo(this.db, 'investment_valuations', this.deps);
    syncedRepo.insert(row, resolveSyncedRepoCtx(this.deps));

    await bestEffortAudit(this.audit, {
      householdId: this.input.householdId,
      entityType: 'investment_valuation',
      entityId: id,
      action: 'create',
      previousValue: null,
      newValue: {
        id,
        investmentAccountId: valuation.investmentAccountId,
        valueCents: valuation.valueCents,
        asOfDate: valuation.asOfDate,
      },
    });

    return createSuccess(valuation);
  }
}
