import {
  deriveInvestment,
  derivePortfolio,
  latestValuation,
  isInvestmentAccountType,
  INVESTMENT_ACCOUNT_TYPES,
  INVESTMENT_TYPE_LABELS,
  type InvestmentAccountEntity,
  type InvestmentValuationEntity,
} from '../InvestmentEntity';

const NOW = '2026-12-01T00:00:00.000Z';

function account(over: Partial<InvestmentAccountEntity> = {}): InvestmentAccountEntity {
  return {
    id: 'acct-1',
    householdId: 'hh-1',
    name: 'Satrix TFSA',
    accountType: 'tfsa',
    institution: 'Satrix',
    isArchived: false,
    sortOrder: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

function valuation(over: Partial<InvestmentValuationEntity> = {}): InvestmentValuationEntity {
  return {
    id: 'val-1',
    householdId: 'hh-1',
    investmentAccountId: 'acct-1',
    valueCents: 4_250_000,
    contributedCents: 3_600_000,
    asOfDate: '2026-11-30',
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

describe('investment account types', () => {
  it('labels every type, so the screen can never render a raw enum', () => {
    for (const type of INVESTMENT_ACCOUNT_TYPES) {
      expect(INVESTMENT_TYPE_LABELS[type]).toBeTruthy();
    }
    expect(Object.keys(INVESTMENT_TYPE_LABELS)).toHaveLength(INVESTMENT_ACCOUNT_TYPES.length);
  });

  it('covers everything the user asked to track', () => {
    // TFSA, unit trusts/ETFs, shares/offshore, crypto and property.
    expect(INVESTMENT_ACCOUNT_TYPES).toEqual(
      expect.arrayContaining(['tfsa', 'unit_trust', 'shares', 'crypto', 'property']),
    );
  });

  it('rejects a type it does not know', () => {
    expect(isInvestmentAccountType('tfsa')).toBe(true);
    expect(isInvestmentAccountType('krugerrands')).toBe(false);
  });
});

describe('latestValuation', () => {
  it('returns null for an account with no statements yet', () => {
    expect(latestValuation([])).toBeNull();
  });

  it('picks the newest as-of date, not the newest row', () => {
    const older = valuation({ id: 'a', asOfDate: '2026-11-30', createdAt: '2026-12-05T00:00:00Z' });
    const newer = valuation({ id: 'b', asOfDate: '2026-12-31', createdAt: '2026-12-01T00:00:00Z' });
    // A back-dated statement entered later must not become "current".
    expect(latestValuation([older, newer])?.id).toBe('b');
  });

  it('breaks a same-date tie the same way on every device', () => {
    // Two devices entering the same statement offline, or a correction
    // re-entered on the same date. An arbitrary pick shows a different balance
    // per device while the underlying data is identical.
    const a = valuation({ id: 'a', asOfDate: '2026-12-31', createdAt: '2026-12-01T00:00:00Z' });
    const b = valuation({ id: 'b', asOfDate: '2026-12-31', createdAt: '2026-12-02T00:00:00Z' });
    expect(latestValuation([a, b])?.id).toBe('b');
    expect(latestValuation([b, a])?.id).toBe('b'); // order of arrival must not matter

    const c = valuation({ id: 'c', asOfDate: '2026-12-31', createdAt: NOW });
    const d = valuation({ id: 'd', asOfDate: '2026-12-31', createdAt: NOW });
    expect(latestValuation([c, d])?.id).toBe('d');
    expect(latestValuation([d, c])?.id).toBe('d');
  });
});

describe('deriveInvestment', () => {
  it('reports an unvalued account as null, NOT as zero', () => {
    const derived = deriveInvestment(account(), []);
    // "R0.00, down 100%" for an account nobody has entered a statement for is
    // a lie about the user's money.
    expect(derived.currentValueCents).toBeNull();
    expect(derived.growthCents).toBeNull();
    expect(derived.growthPercent).toBeNull();
    expect(derived.asOfDate).toBeNull();
    expect(derived.valuationCount).toBe(0);
  });

  it('still reports a genuine zero as zero', () => {
    // A holding really can go to nothing, and that is not the same as unvalued.
    const derived = deriveInvestment(account(), [valuation({ valueCents: 0 })]);
    expect(derived.currentValueCents).toBe(0);
    expect(derived.growthCents).toBe(-3_600_000);
    expect(derived.growthPercent).toBeCloseTo(-100, 10);
  });

  it('derives value, growth and percentage from the newest statement', () => {
    const derived = deriveInvestment(account(), [
      valuation({
        id: 'old',
        asOfDate: '2026-06-30',
        valueCents: 3_800_000,
        contributedCents: 3_000_000,
      }),
      valuation({
        id: 'new',
        asOfDate: '2026-11-30',
        valueCents: 4_250_000,
        contributedCents: 3_600_000,
      }),
    ]);
    expect(derived.currentValueCents).toBe(4_250_000);
    expect(derived.contributedCents).toBe(3_600_000);
    expect(derived.growthCents).toBe(650_000);
    expect(derived.growthPercent).toBeCloseTo(18.055555, 4);
    expect(derived.asOfDate).toBe('2026-11-30');
    expect(derived.valuationCount).toBe(2);
  });

  it('has no growth PERCENTAGE when nothing has been contributed', () => {
    // Growth on a zero base is not 0% and not infinity. Dividing anyway puts
    // `Infinity%` or `NaN%` on the screen.
    const derived = deriveInvestment(account(), [
      valuation({ valueCents: 500_000, contributedCents: 0 }),
    ]);
    expect(derived.growthCents).toBe(500_000);
    expect(derived.growthPercent).toBeNull();
    expect(Number.isFinite(derived.growthPercent as number)).toBe(false);
  });

  it('reports a loss as a negative, not an absolute', () => {
    const derived = deriveInvestment(account(), [
      valuation({ valueCents: 3_000_000, contributedCents: 3_600_000 }),
    ]);
    expect(derived.growthCents).toBe(-600_000);
    expect(derived.growthPercent).toBeLessThan(0);
  });

  it('ignores valuations belonging to a different account', () => {
    const derived = deriveInvestment(account({ id: 'acct-1' }), [
      valuation({ id: 'other', investmentAccountId: 'acct-2', valueCents: 99_999_999 }),
    ]);
    expect(derived.currentValueCents).toBeNull();
    expect(derived.valuationCount).toBe(0);
  });
});

describe('derivePortfolio', () => {
  it('is empty and safe with no accounts at all', () => {
    const portfolio = derivePortfolio([], []);
    expect(portfolio.investments).toEqual([]);
    expect(portfolio.totalValueCents).toBe(0);
    expect(portfolio.totalGrowthPercent).toBeNull();
    expect(portfolio.unvaluedCount).toBe(0);
  });

  it('totals value and contributions across valued accounts', () => {
    const portfolio = derivePortfolio(
      [
        account({ id: 'a', sortOrder: 0 }),
        account({ id: 'b', name: 'Easy Equities', sortOrder: 1 }),
      ],
      [
        valuation({
          id: 'v1',
          investmentAccountId: 'a',
          valueCents: 4_250_000,
          contributedCents: 3_600_000,
        }),
        valuation({
          id: 'v2',
          investmentAccountId: 'b',
          valueCents: 1_000_000,
          contributedCents: 1_200_000,
        }),
      ],
    );
    expect(portfolio.totalValueCents).toBe(5_250_000);
    expect(portfolio.totalContributedCents).toBe(4_800_000);
    expect(portfolio.totalGrowthCents).toBe(450_000);
    expect(portfolio.totalGrowthPercent).toBeCloseTo(9.375, 6);
  });

  it('excludes an archived account from the totals entirely', () => {
    const portfolio = derivePortfolio(
      [account({ id: 'a' }), account({ id: 'b', isArchived: true })],
      [
        valuation({
          id: 'v1',
          investmentAccountId: 'a',
          valueCents: 1_000_000,
          contributedCents: 1_000_000,
        }),
        valuation({
          id: 'v2',
          investmentAccountId: 'b',
          valueCents: 9_000_000,
          contributedCents: 1_000_000,
        }),
      ],
    );
    // An account the user closed must not go on inflating their net worth.
    expect(portfolio.investments).toHaveLength(1);
    expect(portfolio.totalValueCents).toBe(1_000_000);
  });

  it('counts unvalued accounts instead of dragging the percentage down with zeros', () => {
    const portfolio = derivePortfolio(
      [account({ id: 'a' }), account({ id: 'b' }), account({ id: 'c' })],
      [
        valuation({
          id: 'v1',
          investmentAccountId: 'a',
          valueCents: 1_100_000,
          contributedCents: 1_000_000,
        }),
      ],
    );
    expect(portfolio.unvaluedCount).toBe(2);
    expect(portfolio.totalValueCents).toBe(1_100_000);
    // Counting the two unvalued accounts as R0 contributed/R0 value would leave
    // the percentage intact here but understate it the moment they are valued;
    // counting them as R0 value against real contributions would invent a loss.
    expect(portfolio.totalGrowthPercent).toBeCloseTo(10, 10);
  });

  it('orders by sortOrder, then by name, so every device lists them identically', () => {
    const portfolio = derivePortfolio(
      [
        account({ id: 'c', name: 'Zebra', sortOrder: 1 }),
        account({ id: 'a', name: 'Alpha', sortOrder: 2 }),
        account({ id: 'b', name: 'Beta', sortOrder: 1 }),
      ],
      [],
    );
    expect(portfolio.investments.map((i) => i.account.name)).toEqual(['Beta', 'Zebra', 'Alpha']);
  });

  it('does not mutate the array it was given', () => {
    const accounts = [account({ id: 'b', sortOrder: 2 }), account({ id: 'a', sortOrder: 1 })];
    derivePortfolio(accounts, []);
    expect(accounts.map((a) => a.id)).toEqual(['b', 'a']);
  });

  it('keeps cents exact across a large portfolio', () => {
    // Money is integer cents end to end; a float would drift here.
    const accounts = Array.from({ length: 50 }, (_, i) => account({ id: `a-${i}`, sortOrder: i }));
    const valuations = accounts.map((a, i) =>
      valuation({
        id: `v-${i}`,
        investmentAccountId: a.id,
        valueCents: 1_000_001,
        contributedCents: 1_000_000,
      }),
    );
    const portfolio = derivePortfolio(accounts, valuations);
    expect(portfolio.totalValueCents).toBe(50_000_050);
    expect(portfolio.totalGrowthCents).toBe(50);
    expect(Number.isInteger(portfolio.totalValueCents)).toBe(true);
  });
});
