import { addDays, format } from 'date-fns';
import { RecordInvestmentValuationUseCase } from '../RecordInvestmentValuationUseCase';
import type { SyncedRepo } from '../../../data/uow/createSyncedRepo';
import type { InvestmentAccountEntity } from '../InvestmentEntity';

jest.mock('expo-crypto', () => ({ randomUUID: () => 'uuid-val-1' }));
jest.mock('../../shared/bestEffortAudit', () => ({
  bestEffortAudit: jest.fn().mockResolvedValue(undefined),
}));

const mockDb = {} as never;
const mockAudit = { log: jest.fn().mockResolvedValue(undefined) } as never;

const ACCOUNT: InvestmentAccountEntity = {
  id: 'acct-1',
  householdId: 'h1',
  name: 'Satrix TFSA',
  accountType: 'tfsa',
  institution: null,
  isArchived: false,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function fakeRepo(): SyncedRepo & { insert: jest.Mock } {
  return { insert: jest.fn(), update: jest.fn(), softDelete: jest.fn(), increment: jest.fn() };
}

function reader(account: InvestmentAccountEntity | null = ACCOUNT): never {
  return {
    findAccounts: jest.fn().mockResolvedValue(account ? [account] : []),
    findAccountById: jest.fn().mockResolvedValue(account),
    findValuations: jest.fn().mockResolvedValue([]),
  } as never;
}

const input = {
  householdId: 'h1',
  investmentAccountId: 'acct-1',
  valueCents: 4_250_000,
  contributedCents: 3_600_000,
  asOfDate: '2026-11-30',
};

async function run(
  over: Partial<typeof input> = {},
  account = ACCOUNT as InvestmentAccountEntity | null,
) {
  const repo = fakeRepo();
  const result = await new RecordInvestmentValuationUseCase(
    mockDb,
    mockAudit,
    { ...input, ...over },
    { repo },
    reader(account),
  ).execute();
  return { repo, result };
}

describe('RecordInvestmentValuationUseCase', () => {
  beforeEach(() => jest.clearAllMocks());

  it('writes the statement through the oplog', async () => {
    const { repo, result } = await run();
    expect(result.success).toBe(true);
    expect(repo.insert).toHaveBeenCalledTimes(1);
    expect(repo.insert.mock.calls[0][0]).toMatchObject({
      id: 'uuid-val-1',
      household_id: 'h1',
      investment_account_id: 'acct-1',
      value_cents: 4_250_000,
      contributed_cents: 3_600_000,
      as_of_date: '2026-11-30',
    });
  });

  it('sends only real columns', async () => {
    const { repo } = await run();
    const allowed = new Set([
      'id',
      'household_id',
      'investment_account_id',
      'value_cents',
      'contributed_cents',
      'as_of_date',
      'created_at',
      'updated_at',
      'deleted_at',
    ]);
    for (const key of Object.keys(repo.insert.mock.calls[0][0])) {
      expect(allowed.has(key)).toBe(true);
    }
  });

  it('accepts a genuine zero value -- a holding can be worth nothing', async () => {
    const { result, repo } = await run({ valueCents: 0 });
    expect(result.success).toBe(true);
    expect(repo.insert.mock.calls[0][0].value_cents).toBe(0);
  });

  it('accepts zero contributions, for a statement predating the first deposit', async () => {
    const { result } = await run({ contributedCents: 0 });
    expect(result.success).toBe(true);
  });

  it('refuses a negative value, which would become a phantom debt in the total', async () => {
    const { result, repo } = await run({ valueCents: -1 });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe('INVALID_VALUE');
    expect(repo.insert).not.toHaveBeenCalled();
  });

  it('refuses a negative contribution', async () => {
    const { result } = await run({ contributedCents: -5 });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe('INVALID_CONTRIBUTED');
  });

  it('refuses a fractional or unsafe cent amount', async () => {
    for (const valueCents of [1.5, Number.MAX_SAFE_INTEGER + 2, NaN, Infinity]) {
      const { result, repo } = await run({ valueCents });
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.code).toBe('INVALID_VALUE');
      expect(repo.insert).not.toHaveBeenCalled();
    }
  });

  it('refuses a malformed date', async () => {
    for (const asOfDate of ['30-11-2026', '2026-11', 'yesterday', '']) {
      const { result } = await run({ asOfDate });
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.code).toBe('INVALID_DATE');
    }
  });

  it('refuses a statement dated in the future', async () => {
    const { result, repo } = await run({
      asOfDate: format(addDays(new Date(), 1), 'yyyy-MM-dd'),
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe('FUTURE_DATE');
    expect(repo.insert).not.toHaveBeenCalled();
  });

  it("accepts today's statement", async () => {
    const { result } = await run({ asOfDate: format(new Date(), 'yyyy-MM-dd') });
    expect(result.success).toBe(true);
  });

  it('refuses a valuation for an account that does not exist', async () => {
    // The server has NO foreign key -- ops replay in arbitrary order -- so this
    // is the only place a bad account id is caught.
    const { result, repo } = await run({}, null);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe('UNKNOWN_ACCOUNT');
    expect(repo.insert).not.toHaveBeenCalled();
  });

  it('allows a second statement for the same date, which is how a correction works', async () => {
    const { result } = await run({ asOfDate: '2026-11-30', valueCents: 4_300_000 });
    // latestValuation breaks the tie on createdAt, so the figure entered later
    // wins on every device without the user deleting anything first.
    expect(result.success).toBe(true);
  });
});
