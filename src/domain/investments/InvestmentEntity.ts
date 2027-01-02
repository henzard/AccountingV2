/**
 * Investments: what the household OWNS.
 *
 * An account's worth is DERIVED from its valuation series, never stored on the
 * account (see local migration 0018 for why). Everything in this file is pure
 * so the derivation can be tested without a database.
 */

export type InvestmentAccountType =
  | 'tfsa'
  | 'unit_trust'
  | 'shares'
  | 'crypto'
  | 'property'
  | 'retirement'
  | 'other';

export const INVESTMENT_ACCOUNT_TYPES: readonly InvestmentAccountType[] = [
  'tfsa',
  'unit_trust',
  'shares',
  'crypto',
  'property',
  'retirement',
  'other',
];

/** What the user sees. Kept here so the screen and any export agree. */
export const INVESTMENT_TYPE_LABELS: Record<InvestmentAccountType, string> = {
  tfsa: 'Tax-free savings',
  unit_trust: 'Unit trust / ETF',
  shares: 'Shares',
  crypto: 'Crypto',
  property: 'Property',
  retirement: 'Retirement annuity',
  other: 'Other',
};

export function isInvestmentAccountType(value: string): value is InvestmentAccountType {
  return (INVESTMENT_ACCOUNT_TYPES as readonly string[]).includes(value);
}

export interface InvestmentAccountEntity {
  id: string;
  householdId: string;
  name: string;
  accountType: InvestmentAccountType;
  institution: string | null;
  isArchived: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface InvestmentValuationEntity {
  id: string;
  householdId: string;
  investmentAccountId: string;
  valueCents: number;
  /** Cumulative contributions AS AT `asOfDate`, not a delta. */
  contributedCents: number;
  asOfDate: string;
  createdAt: string;
  updatedAt: string;
}

export interface DerivedInvestment {
  account: InvestmentAccountEntity;
  /**
   * null when the account has never been valued — NOT 0. Zero is a real value
   * a crashed holding can legitimately have, and showing "R0.00, down 100%" for
   * an account nobody has entered a statement for yet would be a lie about the
   * user's money.
   */
  currentValueCents: number | null;
  contributedCents: number | null;
  /** currentValue - contributed. null while unvalued. */
  growthCents: number | null;
  /**
   * null when unvalued OR when nothing has been contributed. Growth on a zero
   * base is not 0% and not infinity; it has no percentage, and forcing one
   * produces `Infinity`/`NaN` in the UI.
   */
  growthPercent: number | null;
  asOfDate: string | null;
  valuationCount: number;
}

/**
 * The valuation that represents an account "now": newest `asOfDate`.
 *
 * Ties are broken by `createdAt` then `id`, both of which every device agrees
 * on, because two statements can carry the same date (a correction re-entered,
 * or two devices entering the same statement offline) and a derivation that
 * picked arbitrarily would show a different balance per device while the data
 * was identical.
 */
export function latestValuation(
  valuations: readonly InvestmentValuationEntity[],
): InvestmentValuationEntity | null {
  let best: InvestmentValuationEntity | null = null;
  for (const candidate of valuations) {
    if (best === null) {
      best = candidate;
      continue;
    }
    const byDate = candidate.asOfDate.localeCompare(best.asOfDate);
    if (byDate > 0) {
      best = candidate;
      continue;
    }
    if (byDate < 0) continue;
    const byCreated = candidate.createdAt.localeCompare(best.createdAt);
    if (byCreated > 0 || (byCreated === 0 && candidate.id.localeCompare(best.id) > 0)) {
      best = candidate;
    }
  }
  return best;
}

export function deriveInvestment(
  account: InvestmentAccountEntity,
  valuations: readonly InvestmentValuationEntity[],
): DerivedInvestment {
  const mine = valuations.filter((v) => v.investmentAccountId === account.id);
  const latest = latestValuation(mine);

  if (latest === null) {
    return {
      account,
      currentValueCents: null,
      contributedCents: null,
      growthCents: null,
      growthPercent: null,
      asOfDate: null,
      valuationCount: 0,
    };
  }

  const growthCents = latest.valueCents - latest.contributedCents;
  return {
    account,
    currentValueCents: latest.valueCents,
    contributedCents: latest.contributedCents,
    growthCents,
    growthPercent:
      latest.contributedCents > 0 ? (growthCents / latest.contributedCents) * 100 : null,
    asOfDate: latest.asOfDate,
    valuationCount: mine.length,
  };
}

export interface InvestmentPortfolio {
  investments: DerivedInvestment[];
  /** Sum over VALUED, non-archived accounts only. */
  totalValueCents: number;
  totalContributedCents: number;
  totalGrowthCents: number;
  totalGrowthPercent: number | null;
  /**
   * Accounts with no valuation yet. Surfaced rather than hidden: a total that
   * silently omits three of the user's five accounts is worse than a total next
   * to "3 accounts not yet valued".
   */
  unvaluedCount: number;
}

/**
 * Portfolio roll-up. Archived accounts are excluded entirely — an account the
 * user closed should not go on inflating their net worth — and so are accounts
 * with no valuation, which contribute nothing rather than a zero that would
 * drag the growth percentage down.
 */
export function derivePortfolio(
  accounts: readonly InvestmentAccountEntity[],
  valuations: readonly InvestmentValuationEntity[],
): InvestmentPortfolio {
  const active = accounts
    .filter((a) => !a.isArchived)
    .slice()
    .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));

  const investments = active.map((account) => deriveInvestment(account, valuations));

  let totalValueCents = 0;
  let totalContributedCents = 0;
  let unvaluedCount = 0;
  for (const derived of investments) {
    if (derived.currentValueCents === null) {
      unvaluedCount += 1;
      continue;
    }
    totalValueCents += derived.currentValueCents;
    totalContributedCents += derived.contributedCents ?? 0;
  }

  const totalGrowthCents = totalValueCents - totalContributedCents;
  return {
    investments,
    totalValueCents,
    totalContributedCents,
    totalGrowthCents,
    totalGrowthPercent:
      totalContributedCents > 0 ? (totalGrowthCents / totalContributedCents) * 100 : null,
    unvaluedCount,
  };
}
