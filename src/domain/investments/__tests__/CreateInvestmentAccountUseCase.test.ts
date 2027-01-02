import { CreateInvestmentAccountUseCase } from '../CreateInvestmentAccountUseCase';
import type { SyncedRepo } from '../../../data/uow/createSyncedRepo';
import type { InvestmentAccountEntity } from '../InvestmentEntity';

jest.mock('expo-crypto', () => ({ randomUUID: () => 'uuid-inv-1' }));
jest.mock('../../shared/bestEffortAudit', () => ({
  bestEffortAudit: jest.fn().mockResolvedValue(undefined),
}));

const mockDb = {} as never;
const mockAudit = { log: jest.fn().mockResolvedValue(undefined) } as never;

function fakeRepo(): SyncedRepo & { insert: jest.Mock } {
  return {
    insert: jest.fn(),
    update: jest.fn(),
    softDelete: jest.fn(),
    increment: jest.fn(),
  };
}

function reader(accounts: InvestmentAccountEntity[] = []): never {
  return {
    findAccounts: jest.fn().mockResolvedValue(accounts),
    findAccountById: jest.fn().mockResolvedValue(accounts[0] ?? null),
    findValuations: jest.fn().mockResolvedValue([]),
  } as never;
}

const input = {
  householdId: 'h1',
  name: 'Satrix TFSA',
  accountType: 'tfsa' as const,
  institution: 'Satrix',
};

function existing(over: Partial<InvestmentAccountEntity>): InvestmentAccountEntity {
  return {
    id: 'a1',
    householdId: 'h1',
    name: 'Satrix TFSA',
    accountType: 'tfsa',
    institution: null,
    isArchived: false,
    sortOrder: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

describe('CreateInvestmentAccountUseCase', () => {
  beforeEach(() => jest.clearAllMocks());

  it('writes through the oplog, not straight to the table', async () => {
    const repo = fakeRepo();
    const result = await new CreateInvestmentAccountUseCase(
      mockDb,
      mockAudit,
      input,
      { repo },
      reader(),
    ).execute();

    expect(result.success).toBe(true);
    expect(repo.insert).toHaveBeenCalledTimes(1);
    const [row] = repo.insert.mock.calls[0];
    expect(row).toMatchObject({
      id: 'uuid-inv-1',
      household_id: 'h1',
      name: 'Satrix TFSA',
      account_type: 'tfsa',
      institution: 'Satrix',
      sort_order: 0,
    });
  });

  it('never sends a key the server would reject as forbidden_column', async () => {
    const repo = fakeRepo();
    await new CreateInvestmentAccountUseCase(
      mockDb,
      mockAudit,
      input,
      { repo },
      reader(),
    ).execute();

    // apply_one_op derives its allowlist from the real columns MINUS id and
    // household_id, so an extra key is refused outright and the row never
    // reaches the other phone.
    const allowed = new Set([
      'id',
      'household_id',
      'name',
      'account_type',
      'institution',
      'is_archived',
      'sort_order',
      'created_at',
      'updated_at',
      'deleted_at',
    ]);
    for (const key of Object.keys(repo.insert.mock.calls[0][0])) {
      expect(allowed.has(key)).toBe(true);
    }
  });

  it('rejects a blank or whitespace-only name', async () => {
    for (const name of ['', '   ']) {
      const repo = fakeRepo();
      const result = await new CreateInvestmentAccountUseCase(
        mockDb,
        mockAudit,
        { ...input, name },
        { repo },
        reader(),
      ).execute();
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.code).toBe('INVALID_NAME');
      expect(repo.insert).not.toHaveBeenCalled();
    }
  });

  it('trims the name it stores', async () => {
    const repo = fakeRepo();
    await new CreateInvestmentAccountUseCase(
      mockDb,
      mockAudit,
      { ...input, name: '  Satrix TFSA  ' },
      { repo },
      reader(),
    ).execute();
    expect(repo.insert.mock.calls[0][0].name).toBe('Satrix TFSA');
  });

  it('rejects a type the build does not know', async () => {
    const repo = fakeRepo();
    const result = await new CreateInvestmentAccountUseCase(
      mockDb,
      mockAudit,
      { ...input, accountType: 'krugerrands' as never },
      { repo },
      reader(),
    ).execute();
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe('INVALID_TYPE');
    expect(repo.insert).not.toHaveBeenCalled();
  });

  it('refuses a duplicate name regardless of case or padding', async () => {
    const repo = fakeRepo();
    const result = await new CreateInvestmentAccountUseCase(
      mockDb,
      mockAudit,
      { ...input, name: '  satrix tfsa ' },
      { repo },
      reader([existing({ name: 'Satrix TFSA' })]),
    ).execute();

    // Two of the same account would silently DOUBLE the portfolio total once
    // both are valued.
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe('DUPLICATE_NAME');
    expect(repo.insert).not.toHaveBeenCalled();
  });

  it('allows a genuinely different name alongside an existing one', async () => {
    const repo = fakeRepo();
    const result = await new CreateInvestmentAccountUseCase(
      mockDb,
      mockAudit,
      { ...input, name: 'Easy Equities' },
      { repo },
      reader([existing({ name: 'Satrix TFSA' })]),
    ).execute();
    expect(result.success).toBe(true);
    expect(repo.insert.mock.calls[0][0].sort_order).toBe(1);
  });

  it('stores a blank institution as null rather than an empty string', async () => {
    const repo = fakeRepo();
    await new CreateInvestmentAccountUseCase(
      mockDb,
      mockAudit,
      { ...input, institution: '   ' },
      { repo },
      reader(),
    ).execute();
    expect(repo.insert.mock.calls[0][0].institution).toBeNull();
  });

  it('leaves is_archived to the column default, never binding a JS boolean', async () => {
    const repo = fakeRepo();
    await new CreateInvestmentAccountUseCase(
      mockDb,
      mockAudit,
      input,
      { repo },
      reader(),
    ).execute();
    // SQLite has no boolean type and the op payload is bound straight through.
    expect(repo.insert.mock.calls[0][0]).not.toHaveProperty('is_archived');
  });
});
