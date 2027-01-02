import { and, asc, eq, isNull } from 'drizzle-orm';
import type { ExpoSQLiteDatabase } from 'drizzle-orm/expo-sqlite';
import type * as schema from '../local/schema';
import { investmentAccounts, investmentValuations } from '../local/schema';
import type {
  InvestmentAccountEntity,
  InvestmentAccountType,
  InvestmentValuationEntity,
} from '../../domain/investments/InvestmentEntity';

/**
 * Reads only. Every write goes through a use case and the oplog, never through
 * this class -- a direct write here would never reach the user's other phone.
 */
export class DrizzleInvestmentRepository {
  constructor(private readonly db: ExpoSQLiteDatabase<typeof schema>) {}

  async findAccounts(householdId: string): Promise<InvestmentAccountEntity[]> {
    const rows = await this.db
      .select()
      .from(investmentAccounts)
      .where(
        and(eq(investmentAccounts.householdId, householdId), isNull(investmentAccounts.deletedAt)),
      )
      .orderBy(asc(investmentAccounts.sortOrder), asc(investmentAccounts.name));
    return rows.map((r) => ({
      id: r.id,
      householdId: r.householdId,
      name: r.name,
      // A newer phone can sync a type this build has never heard of. Widening
      // it to the union here rather than rejecting the row keeps the account
      // visible and its value counted; the screen falls back to a plain label.
      accountType: r.accountType as InvestmentAccountType,
      institution: r.institution,
      isArchived: r.isArchived,
      sortOrder: r.sortOrder,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));
  }

  async findAccountById(id: string, householdId: string): Promise<InvestmentAccountEntity | null> {
    const accounts = await this.findAccounts(householdId);
    return accounts.find((a) => a.id === id) ?? null;
  }

  async findValuations(householdId: string): Promise<InvestmentValuationEntity[]> {
    const rows = await this.db
      .select()
      .from(investmentValuations)
      .where(
        and(
          eq(investmentValuations.householdId, householdId),
          isNull(investmentValuations.deletedAt),
        ),
      )
      .orderBy(asc(investmentValuations.asOfDate));
    return rows.map((r) => ({
      id: r.id,
      householdId: r.householdId,
      investmentAccountId: r.investmentAccountId,
      valueCents: r.valueCents,
      contributedCents: r.contributedCents,
      asOfDate: r.asOfDate,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));
  }
}
