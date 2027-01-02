// tests/realsql/twoDevice/investmentsConvergence.test.ts
//
// THE REGISTRATION GATE for investments.
//
// Adding a synced table means registering it in SIX places, and missing any one
// of them fails SILENTLY rather than loudly:
//
//   1. the server table + RLS + grants          (supabase/migrations/0024)
//   2. private.apply_one_op's  `c_tables`       (supabase/migrations/0024)
//   3. public.sync_row_state's `c_tables`       (supabase/migrations/0024)  <- easy to miss
//   4. the local SQLite table                   (local migration 0018)
//   5. the Drizzle journal + migrations.js      (local migration 0018)
//   6. RestoreService.fetchSnapshot             (a restored device, see below)
//
// Miss 2 and every investment op comes back `unsupported`, so investments stay
// device-local forever and nothing anywhere says so. Miss 4 and the authoring
// device writes ops its own partner silently skips. This file drives the REAL
// public.sync_push / public.sync_pull against a live local Postgres, so any of
// those omissions fails here instead of in production.
//
// Server state is rolled back per test, exactly as convergence.test.ts does.

import { Client } from 'pg';
import { TwoDeviceHarness, Device, seedHousehold, setSessionUser, TEST_USER_UUID } from './harness';

const PG = {
  host: process.env.PGHOST ?? '127.0.0.1',
  port: Number(process.env.PGPORT ?? 54322),
  user: process.env.PGUSER ?? 'postgres',
  password: process.env.PGPASSWORD ?? 'postgres',
  database: process.env.PGDATABASE ?? 'postgres',
};

const HH = 'hh-investments';
const NOW = '2026-01-01T00:00:00.000Z';

let client: Client;

beforeAll(async () => {
  client = new Client({ ...PG, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
  } catch (e) {
    throw new Error(
      `Investments convergence harness could not reach local Postgres at ${PG.host}:${PG.port} ` +
        `(${(e as Error).message}). Start the local Supabase stack (\`supabase start\`) — this ` +
        `tier drives the REAL sync_push/sync_pull RPCs and cannot run without it.`,
    );
  }
  await setSessionUser(client);
});

afterAll(async () => {
  if (client) await client.end();
});

beforeEach(async () => {
  await client.query('BEGIN');
});
afterEach(async () => {
  await client.query('ROLLBACK');
});

/**
 * `is_archived` is deliberately absent: the harness binds payload values
 * straight through to SQLite, which has no boolean type, so booleans are left
 * to their column defaults (see `debtRow`).
 */
function accountRow(
  id: string,
  householdId: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    household_id: householdId,
    name: 'Satrix TFSA',
    account_type: 'tfsa',
    institution: 'Satrix',
    sort_order: 0,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function valuationRow(
  id: string,
  householdId: string,
  accountId: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    household_id: householdId,
    investment_account_id: accountId,
    value_cents: 4250000,
    contributed_cents: 3600000,
    as_of_date: '2026-12-31',
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

describe('investments replicate through the real sync path', () => {
  let harness: TwoDeviceHarness;
  let deviceA: Device;
  let deviceB: Device;

  beforeEach(async () => {
    await seedHousehold(client, HH);
    harness = new TwoDeviceHarness(client);
    deviceA = harness.addDevice('device-a', TEST_USER_UUID);
    deviceB = harness.addDevice('device-b', TEST_USER_UUID);
  });

  afterEach(() => {
    harness.closeAll();
  });

  it('accepts an investment account — the allowlist in apply_one_op', async () => {
    harness.deviceWrite(deviceA, {
      kind: 'insert',
      table: 'investment_accounts',
      row: accountRow('acct-1', HH),
    });

    const results = await harness.push(deviceA);

    // `unsupported` here means migration 0024 did not extend c_tables.
    expect(results.map((r) => r.status)).toEqual(['applied']);
  });

  it('carries an account and its valuations to the other device', async () => {
    harness.deviceWrite(deviceA, {
      kind: 'insert',
      table: 'investment_accounts',
      row: accountRow('acct-1', HH),
    });
    harness.deviceWrite(deviceA, {
      kind: 'insert',
      table: 'investment_valuations',
      row: valuationRow('val-1', HH, 'acct-1'),
    });
    harness.deviceWrite(deviceA, {
      kind: 'insert',
      table: 'investment_valuations',
      row: valuationRow('val-2', HH, 'acct-1', {
        value_cents: 4600000,
        contributed_cents: 3700000,
        as_of_date: '2027-01-31',
      }),
    });

    await harness.push(deviceA);
    await harness.pull(deviceB, HH);

    expect(harness.snapshot(deviceB, 'investment_accounts', HH)).toEqual(
      harness.snapshot(deviceA, 'investment_accounts', HH),
    );
    expect(harness.snapshot(deviceB, 'investment_valuations', HH)).toEqual(
      harness.snapshot(deviceA, 'investment_valuations', HH),
    );

    // The series is what makes growth answerable, so both rows must survive —
    // not just the newest.
    const valuations = harness.snapshot(deviceB, 'investment_valuations', HH);
    expect(Object.keys(valuations).sort()).toEqual(['val-1', 'val-2']);
    expect(valuations['val-2'].value_cents).toBe(4600000);
  });

  it('a valuation that arrives BEFORE its account still lands', async () => {
    // Ops replay in oplog order and two offline devices can push an account
    // and its first valuation in either order. A foreign key would make this
    // op fail outright instead of becoming meaningful once the account lands,
    // which is why investment_valuations has none.
    harness.deviceWrite(deviceA, {
      kind: 'insert',
      table: 'investment_valuations',
      row: valuationRow('val-orphan', HH, 'acct-not-here-yet'),
    });

    const results = await harness.push(deviceA);

    expect(results.map((r) => r.status)).toEqual(['applied']);
  });

  it('converges a rename and an archive', async () => {
    harness.deviceWrite(deviceA, {
      kind: 'insert',
      table: 'investment_accounts',
      row: accountRow('acct-1', HH),
    });
    await harness.push(deviceA);
    await harness.pull(deviceB, HH);

    harness.deviceWrite(deviceB, {
      kind: 'update',
      table: 'investment_accounts',
      id: 'acct-1',
      householdId: HH,
      fields: { name: 'Satrix TFSA (closed)', is_archived: 1, updated_at: NOW },
    });
    await harness.push(deviceB);
    await harness.pull(deviceA, HH);

    const onA = harness.snapshot(deviceA, 'investment_accounts', HH);
    expect(onA['acct-1'].name).toBe('Satrix TFSA (closed)');
    expect(onA).toEqual(harness.snapshot(deviceB, 'investment_accounts', HH));
  });

  it('converges a delete as a tombstone on both devices', async () => {
    harness.deviceWrite(deviceA, {
      kind: 'insert',
      table: 'investment_accounts',
      row: accountRow('acct-1', HH),
    });
    await harness.push(deviceA);
    await harness.pull(deviceB, HH);

    harness.deviceWrite(deviceA, {
      kind: 'delete',
      table: 'investment_accounts',
      id: 'acct-1',
      householdId: HH,
    });
    await harness.push(deviceA);
    await harness.pull(deviceB, HH);

    expect(harness.snapshot(deviceB, 'investment_accounts', HH)).toEqual(
      harness.snapshot(deviceA, 'investment_accounts', HH),
    );
    expect(harness.snapshot(deviceB, 'investment_accounts', HH)['acct-1'].deleted_at).toBe(
      '<deleted>',
    );
  });

  it('sync_row_state serves both tables — the SECOND allowlist', async () => {
    harness.deviceWrite(deviceA, {
      kind: 'insert',
      table: 'investment_accounts',
      row: accountRow('acct-1', HH),
    });
    harness.deviceWrite(deviceA, {
      kind: 'insert',
      table: 'investment_valuations',
      row: valuationRow('val-1', HH, 'acct-1'),
    });
    await harness.push(deviceA);

    // public.sync_row_state keeps a c_tables allowlist of its OWN, separate
    // from apply_one_op's. Extending only apply_one_op leaves writes working
    // and this raising `unsupported table`, which is why it is asserted apart.
    const account = await client.query('SELECT public.sync_row_state($1, $2, $3) AS row', [
      HH,
      'investment_accounts',
      'acct-1',
    ]);
    expect(account.rows[0].row.name).toBe('Satrix TFSA');

    const valuation = await client.query('SELECT public.sync_row_state($1, $2, $3) AS row', [
      HH,
      'investment_valuations',
      'val-1',
    ]);
    expect(valuation.rows[0].row.value_cents).toBe(4250000);
  });

  it('refuses a payload key that is not a real column', async () => {
    harness.deviceWrite(deviceA, {
      kind: 'insert',
      table: 'investment_accounts',
      row: accountRow('acct-bad', HH, { not_a_column: 1 }),
    });

    const results = await harness.push(deviceA);

    expect(results[0].status).toBe('rejected');
    expect(results[0].code).toBe('forbidden_column');
  });
});
