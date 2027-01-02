import { randomUUID } from 'expo-crypto';
import type { ExpoSQLiteDatabase } from 'drizzle-orm/expo-sqlite';
import type * as schema from '../../data/local/schema';
import type { AuditLogger } from '../../data/audit/AuditLogger';
import { DrizzleInvestmentRepository } from '../../data/repositories/DrizzleInvestmentRepository';
import { resolveSyncedRepo, resolveSyncedRepoCtx } from '../shared/syncWrite';
import type { SyncWriteDeps } from '../shared/syncWrite';
import type { Result } from '../shared/types';
import { createSuccess, createFailure } from '../shared/types';
import { bestEffortAudit } from '../shared/bestEffortAudit';
import {
  isInvestmentAccountType,
  type InvestmentAccountEntity,
  type InvestmentAccountType,
} from './InvestmentEntity';

export interface CreateInvestmentAccountInput {
  householdId: string;
  name: string;
  accountType: InvestmentAccountType;
  institution: string | null;
}

export class CreateInvestmentAccountUseCase {
  private readonly repo: DrizzleInvestmentRepository;

  constructor(
    private readonly db: ExpoSQLiteDatabase<typeof schema>,
    private readonly audit: AuditLogger,
    private readonly input: CreateInvestmentAccountInput,
    private readonly deps: SyncWriteDeps = {},
    repo?: DrizzleInvestmentRepository,
  ) {
    this.repo = repo ?? new DrizzleInvestmentRepository(db);
  }

  async execute(): Promise<Result<InvestmentAccountEntity>> {
    const name = this.input.name.trim();
    if (name === '') {
      return createFailure({ code: 'INVALID_NAME', message: 'Give the investment a name' });
    }
    if (!isInvestmentAccountType(this.input.accountType)) {
      return createFailure({
        code: 'INVALID_TYPE',
        message: `Unknown investment type: ${this.input.accountType}`,
      });
    }

    const existing = await this.repo.findAccounts(this.input.householdId);
    // Case-insensitive, because "Satrix TFSA" and "satrix tfsa" are the same
    // account to the person typing them, and two of them would silently double
    // the portfolio total once both are valued.
    if (existing.some((a) => a.name.trim().toLowerCase() === name.toLowerCase())) {
      return createFailure({
        code: 'DUPLICATE_NAME',
        message: `You already have an investment called ${name}`,
      });
    }

    const now = new Date().toISOString();
    const id = randomUUID();
    const institution = this.input.institution?.trim() ?? '';

    const account: InvestmentAccountEntity = {
      id,
      householdId: this.input.householdId,
      name,
      accountType: this.input.accountType,
      institution: institution === '' ? null : institution,
      isArchived: false,
      // Appended last. Deliberately NOT max+1 computed per device: two phones
      // offline would both pick the same number, and the list order is
      // tie-broken by name anyway.
      sortOrder: existing.length,
      createdAt: now,
      updatedAt: now,
    };

    const row: Record<string, unknown> = {
      id: account.id,
      household_id: account.householdId,
      name: account.name,
      account_type: account.accountType,
      institution: account.institution,
      sort_order: account.sortOrder,
      created_at: account.createdAt,
      updated_at: account.updatedAt,
    };

    const syncedRepo = resolveSyncedRepo(this.db, 'investment_accounts', this.deps);
    syncedRepo.insert(row, resolveSyncedRepoCtx(this.deps));

    await bestEffortAudit(this.audit, {
      householdId: this.input.householdId,
      entityType: 'investment_account',
      entityId: id,
      action: 'create',
      previousValue: null,
      newValue: { id, name: account.name, accountType: account.accountType },
    });

    return createSuccess(account);
  }
}
