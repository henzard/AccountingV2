import { ImportCSVUseCase } from '../ImportCSVUseCase';
import type { CSVTransactionRow } from '../ImportCSVUseCase';
import type { SyncedRepo } from '../../../data/uow/createSyncedRepo';
import { classifyMoney } from '../moneyDirection';

jest.mock('expo-crypto', () => ({
  randomUUID: jest.fn(() => 'uuid-' + Math.random().toString(36).substring(7)),
}));

/**
 * A bank statement contains money going BOTH ways. These cover the direction
 * rules specifically: which envelope a row lands in, and with which sign.
 *
 * The regression behind them: parseCSV used to apply Math.abs, so every credit
 * on the statement — salary, refund, transfer in — was imported as SPENDING of
 * the same size. A R30,000 salary became R30,000 spent.
 */

type EnvelopeRow = {
  id: string;
  envelopeType: string;
  isArchived?: boolean | number | null;
  deletedAt?: string | null;
};

/**
 * Two queues, because the use case asks two shapes of question: a single
 * envelope by id (`.limit(1)`) and a list (awaited directly). Keying on the
 * shape rather than a global call counter keeps each test's fixtures readable
 * and stops an added query from silently shifting every later answer.
 */
function makeSelectMock(options: {
  singles?: unknown[][]; // answers to `.limit(1)` lookups, in order
  lists?: unknown[][]; // answers to awaited list queries, in order
}) {
  const singles = [...(options.singles ?? [])];
  const lists = [...(options.lists ?? [])];

  return jest.fn().mockImplementation(() => {
    const whereResult = {
      limit: jest.fn().mockImplementation(() => Promise.resolve(singles.shift() ?? [])),
    };
    Object.assign(whereResult, {
      then: (resolve: (value: unknown) => unknown) =>
        Promise.resolve(lists.shift() ?? []).then(resolve),
    });
    return {
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue(whereResult),
      }),
    };
  });
}

function makeDb(options: Parameters<typeof makeSelectMock>[0]) {
  return { select: makeSelectMock(options) } as never;
}

const audit = { log: jest.fn().mockResolvedValue(undefined) } as never;

function makeFakeRepo(): SyncedRepo & { insert: jest.Mock } {
  return { insert: jest.fn(), update: jest.fn(), softDelete: jest.fn(), increment: jest.fn() };
}

const SPENDING: EnvelopeRow = { id: 'env-spend', envelopeType: 'spending' };
const INCOME: EnvelopeRow = { id: 'env-income', envelopeType: 'income' };

function rows(...amounts: Array<[string, number]>): CSVTransactionRow[] {
  return amounts.map(([description, amount], index) => ({
    date: `2026-09-${String(15 + index).padStart(2, '0')}`,
    description,
    amount,
  }));
}

/** What the app itself would call the row we inserted. */
function kindOfInsert(call: Record<string, unknown>, envelopeType: string) {
  return classifyMoney({
    amountCents: call.amount_cents as number,
    envelopeType: envelopeType as never,
  });
}

describe('ImportCSVUseCase — money direction', () => {
  beforeEach(() => jest.clearAllMocks());

  it('imports a debit as spending on the matched envelope', async () => {
    const repo = makeFakeRepo();
    const uc = new ImportCSVUseCase(
      makeDb({ singles: [[SPENDING]] }),
      audit,
      { householdId: 'hh-1', envelopeId: 'env-spend', rows: rows(['Pick n Pay', -12550]) },
      { repo },
    );

    const result = await uc.execute();

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({ imported: 1, income: 0, refunds: 0, skipped: 0 });
    const inserted = repo.insert.mock.calls[0][0];
    expect(inserted.envelope_id).toBe('env-spend');
    expect(inserted.amount_cents).toBe(12550);
    expect(kindOfInsert(inserted, 'spending')).toBe('spend');
  });

  it('imports an unmapped credit as income on the income envelope', async () => {
    const repo = makeFakeRepo();
    const uc = new ImportCSVUseCase(
      makeDb({ singles: [[SPENDING], [INCOME]] }),
      audit,
      {
        householdId: 'hh-1',
        envelopeId: 'env-spend',
        incomeEnvelopeId: 'env-income',
        rows: rows(['Salary ACME', 3000000]),
      },
      { repo },
    );

    const result = await uc.execute();

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({ imported: 1, income: 1, refunds: 0 });
    const inserted = repo.insert.mock.calls[0][0];
    // The salary goes to the income envelope, NOT to the spending envelope.
    expect(inserted.envelope_id).toBe('env-income');
    expect(inserted.amount_cents).toBe(3000000);
    // And the app classifies it as money IN, so no spent total counts it.
    expect(kindOfInsert(inserted, 'income')).toBe('income');
  });

  it('imports a credit that matches a keyword as a refund against that envelope', async () => {
    const repo = makeFakeRepo();
    const uc = new ImportCSVUseCase(
      makeDb({ singles: [[SPENDING], [INCOME]], lists: [[{ id: 'env-groceries' }]] }),
      audit,
      {
        householdId: 'hh-1',
        envelopeId: 'env-spend',
        incomeEnvelopeId: 'env-income',
        keywordMapping: { 'pick n pay': 'env-groceries' },
        rows: rows(['Pick n Pay refund', 5000]),
      },
      { repo },
    );

    const result = await uc.execute();

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({ imported: 1, income: 0, refunds: 1 });
    const inserted = repo.insert.mock.calls[0][0];
    // Money back into the budget it came out of, stored negative so it nets
    // that envelope's spent total down.
    expect(inserted.envelope_id).toBe('env-groceries');
    expect(inserted.amount_cents).toBe(-5000);
    expect(kindOfInsert(inserted, 'spending')).toBe('refund');
  });

  it("inverts the signs under the 'debits-positive' convention", async () => {
    const repo = makeFakeRepo();
    const uc = new ImportCSVUseCase(
      makeDb({ singles: [[SPENDING], [INCOME]] }),
      audit,
      {
        householdId: 'hh-1',
        envelopeId: 'env-spend',
        incomeEnvelopeId: 'env-income',
        amountConvention: 'debits-positive',
        rows: rows(['Pick n Pay', 12550], ['Salary', -3000000]),
      },
      { repo },
    );

    const result = await uc.execute();

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({ imported: 2, income: 1, refunds: 0 });
    const [spend, salary] = repo.insert.mock.calls.map((call) => call[0]);
    expect(spend).toMatchObject({ envelope_id: 'env-spend', amount_cents: 12550 });
    expect(salary).toMatchObject({ envelope_id: 'env-income', amount_cents: 3000000 });
  });

  it('keeps a mixed statement on the right side of the ledger', async () => {
    const repo = makeFakeRepo();
    const uc = new ImportCSVUseCase(
      makeDb({ singles: [[SPENDING], [INCOME]] }),
      audit,
      {
        householdId: 'hh-1',
        envelopeId: 'env-spend',
        incomeEnvelopeId: 'env-income',
        rows: rows(['Pick n Pay', -12550], ['Salary', 3000000], ['Shell', -8500]),
      },
      { repo },
    );

    const result = await uc.execute();

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({ imported: 3, income: 1, refunds: 0 });

    const spendTotal = repo.insert.mock.calls
      .map((call) => call[0])
      .filter((row) => row.envelope_id === 'env-spend')
      .reduce((sum, row) => sum + (row.amount_cents as number), 0);
    // The salary is absent from spending, not netted into it.
    expect(spendTotal).toBe(21050);
  });

  describe('envelope eligibility', () => {
    it('refuses an archived target envelope', async () => {
      const uc = new ImportCSVUseCase(
        makeDb({ singles: [[{ ...SPENDING, isArchived: true }]] }),
        audit,
        { householdId: 'hh-1', envelopeId: 'env-spend', rows: rows(['Pick n Pay', -1]) },
        { repo: makeFakeRepo() },
      );

      const result = await uc.execute();

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error.code).toBe('ENVELOPE_ARCHIVED');
    });

    it('refuses a deleted target envelope', async () => {
      const uc = new ImportCSVUseCase(
        makeDb({ singles: [[{ ...SPENDING, deletedAt: '2026-09-01T00:00:00.000Z' }]] }),
        audit,
        { householdId: 'hh-1', envelopeId: 'env-spend', rows: rows(['Pick n Pay', -1]) },
        { repo: makeFakeRepo() },
      );

      const result = await uc.execute();

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error.code).toBe('ENVELOPE_ARCHIVED');
    });

    it('refuses an archived mapped envelope', async () => {
      const uc = new ImportCSVUseCase(
        makeDb({
          singles: [[SPENDING]],
          lists: [[{ id: 'env-old', envelopeType: 'spending', isArchived: true }]],
        }),
        audit,
        {
          householdId: 'hh-1',
          envelopeId: 'env-spend',
          keywordMapping: { fuel: 'env-old' },
          rows: rows(['Shell', -1]),
        },
        { repo: makeFakeRepo() },
      );

      const result = await uc.execute();

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error.code).toBe('ENVELOPE_ARCHIVED');
    });

    it('refuses an income envelope that is not income-typed', async () => {
      const uc = new ImportCSVUseCase(
        makeDb({ singles: [[SPENDING], [{ id: 'env-other', envelopeType: 'savings' }]] }),
        audit,
        {
          householdId: 'hh-1',
          envelopeId: 'env-spend',
          incomeEnvelopeId: 'env-other',
          rows: rows(['Salary', 1]),
        },
        { repo: makeFakeRepo() },
      );

      const result = await uc.execute();

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error.code).toBe('INVALID_ENVELOPE_TYPE');
    });

    it('refuses a missing income envelope before importing anything', async () => {
      const repo = makeFakeRepo();
      const uc = new ImportCSVUseCase(
        makeDb({ singles: [[SPENDING], []] }),
        audit,
        {
          householdId: 'hh-1',
          envelopeId: 'env-spend',
          incomeEnvelopeId: 'env-gone',
          rows: rows(['Pick n Pay', -12550], ['Salary', 3000000]),
        },
        { repo },
      );

      const result = await uc.execute();

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error.code).toBe('ENVELOPE_NOT_FOUND');
      // Nothing was written: the whole import is refused, not half-applied.
      expect(repo.insert).not.toHaveBeenCalled();
    });
  });
});
