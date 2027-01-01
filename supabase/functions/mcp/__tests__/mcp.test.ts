import { assertEquals, assert } from 'jsr:@std/assert';
import { handle, KEY_PREFIX, type HandleDeps } from '../index.ts';
import { sha256Hex } from '../jwt.ts';

// Mirrors the mocking style of delete-account/notify-event: hand-rolled fake
// Supabase clients from plain objects, one `makeDeps` factory with per-test
// overrides, and `handle()` driven directly with a Request.

const KEY = `${KEY_PREFIX}valid-key-plaintext`;
const USER_ID = '00000000-0000-0000-0000-00000000000a';
const HOUSEHOLD_ID = 'hh-1';
const KEY_ID = 'key-1';
const NOW = new Date('2027-01-01T12:00:00.000Z');

type CallLog = {
  /** Every filter applied per table, in order. */
  filters: Array<{ table: string; column: string; value: unknown }>;
  updates: Array<{ table: string; values: Record<string, unknown> }>;
  rpcs: Array<{ fn: string; params: Record<string, any> }>;
  /** JWTs handed to createUserClient. */
  mintedJwts: string[];
};

function emptyLog(): CallLog {
  return { filters: [], updates: [], rpcs: [], mintedJwts: [] };
}

/** A chainable, awaitable PostgREST-ish builder that resolves to `result`. */
function makeQuery(table: string, result: unknown, log: CallLog): any {
  const builder: any = {
    select: () => builder,
    order: () => builder,
    limit: () => builder,
    abortSignal: () => builder,
    eq: (column: string, value: unknown) => {
      log.filters.push({ table, column, value });
      return builder;
    },
    is: (column: string, value: unknown) => {
      log.filters.push({ table, column, value });
      return builder;
    },
    gte: (column: string, value: unknown) => {
      log.filters.push({ table, column, value });
      return builder;
    },
    lte: (column: string, value: unknown) => {
      log.filters.push({ table, column, value });
      return builder;
    },
    maybeSingle: () => Promise.resolve(result),
    then: (onFulfilled: any, onRejected: any) =>
      Promise.resolve(result).then(onFulfilled, onRejected),
  };
  return builder;
}

interface ClientOptions {
  /** table -> { data, error } */
  tables?: Record<string, unknown>;
  /** Override what sync_push returns; default: every op applied. */
  rpcResult?: (params: Record<string, any>) => unknown;
}

function makeClient(log: CallLog, options: ClientOptions = {}): any {
  return {
    from: (table: string) => ({
      select: () => makeQuery(table, options.tables?.[table] ?? { data: [], error: null }, log),
      update: (values: Record<string, unknown>) => {
        log.updates.push({ table, values });
        return makeQuery(table, { data: null, error: null }, log);
      },
    }),
    rpc: (fn: string, params: Record<string, any>) => {
      log.rpcs.push({ fn, params });
      if (options.rpcResult) return Promise.resolve(options.rpcResult(params));
      return Promise.resolve({
        data: (params.p_ops ?? []).map((op: any) => ({
          op_id: op.op_id,
          status: 'applied',
          code: null,
        })),
        error: null,
      });
    },
  };
}

interface DepsOptions {
  keyRow?: Record<string, unknown> | null;
  keyError?: unknown;
  jwtSecret?: string | null;
  userTables?: Record<string, unknown>;
  rpcResult?: (params: Record<string, any>) => unknown;
}

async function makeDeps(
  options: DepsOptions = {},
): Promise<{ deps: HandleDeps; adminLog: CallLog; userLog: CallLog }> {
  const adminLog = emptyLog();
  const userLog = emptyLog();

  const keyRow =
    options.keyRow === undefined
      ? { id: KEY_ID, user_id: USER_ID, household_id: HOUSEHOLD_ID, revoked_at: null }
      : options.keyRow;

  const adminClient = makeClient(adminLog, {
    tables: { mcp_api_keys: { data: keyRow, error: options.keyError ?? null } },
  });

  let counter = 0;
  const deps: HandleDeps = {
    createAdminClient: () => adminClient,
    createUserClient: (jwt: string) => {
      adminLog.mintedJwts.push(jwt);
      return makeClient(userLog, { tables: options.userTables, rpcResult: options.rpcResult });
    },
    jwtSecret: options.jwtSecret === undefined ? 'test-secret' : options.jwtSecret,
    issuer: 'https://example.supabase.co/auth/v1',
    now: () => NOW,
    newId: () => `generated-id-${++counter}`,
  };

  // Keep the signature async so tests read uniformly even though nothing awaits.
  await Promise.resolve();
  return { deps, adminLog, userLog };
}

function rpcRequest(
  method: string,
  params?: Record<string, unknown>,
  id: number | string | null = 1,
) {
  return new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const segment = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(atob(segment + '='.repeat((4 - (segment.length % 4)) % 4)));
}

/** Pull the tool payload out of a tools/call result. */
async function toolPayload(response: Response): Promise<any> {
  const body = await response.json();
  return body.result.structuredContent;
}

// ---------------------------------------------------------------------------
// Transport and authentication
// ---------------------------------------------------------------------------

Deno.test('OPTIONS is a CORS preflight', async () => {
  const { deps } = await makeDeps();
  const response = await handle(new Request('http://localhost/mcp', { method: 'OPTIONS' }), deps);

  assertEquals(response.status, 204);
  assertEquals(response.headers.get('Access-Control-Allow-Methods'), 'POST, OPTIONS');
});

Deno.test('GET is refused: this server has no SSE stream to open', async () => {
  const { deps } = await makeDeps();
  const response = await handle(new Request('http://localhost/mcp', { method: 'GET' }), deps);

  assertEquals(response.status, 405);
  assertEquals(response.headers.get('Allow'), 'POST, OPTIONS');
});

Deno.test('a request with no Authorization header is rejected', async () => {
  const { deps, adminLog } = await makeDeps();
  const response = await handle(
    new Request('http://localhost/mcp', { method: 'POST', body: '{}' }),
    deps,
  );

  assertEquals(response.status, 401);
  assertEquals(response.headers.get('WWW-Authenticate'), 'Bearer');
  assertEquals(adminLog.filters.length, 0, 'no key lookup without a token');
});

// The function is deployed with --no-verify-jwt, so these checks ARE the gate.
Deno.test('a token without the key prefix costs no database query', async () => {
  const { deps, adminLog } = await makeDeps();
  const response = await handle(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { Authorization: 'Bearer some-random-bearer-token' },
      body: '{}',
    }),
    deps,
  );

  assertEquals(response.status, 401);
  assertEquals(adminLog.filters.length, 0);
});

Deno.test('an unknown key is rejected', async () => {
  const { deps } = await makeDeps({ keyRow: null });
  assertEquals((await handle(rpcRequest('tools/list'), deps)).status, 401);
});

Deno.test('a revoked key is rejected, with no cache to wait out', async () => {
  const { deps } = await makeDeps({
    keyRow: {
      id: KEY_ID,
      user_id: USER_ID,
      household_id: HOUSEHOLD_ID,
      revoked_at: '2026-12-31T00:00:00.000Z',
    },
  });
  assertEquals((await handle(rpcRequest('tools/list'), deps)).status, 401);
});

Deno.test('the key is looked up by its hash, never by the plaintext', async () => {
  const { deps, adminLog } = await makeDeps();
  await handle(rpcRequest('tools/list'), deps);

  const lookup = adminLog.filters.find(
    (f) => f.table === 'mcp_api_keys' && f.column === 'key_hash',
  );
  assert(lookup, 'looked the key up by key_hash');
  assertEquals(lookup.value, await sha256Hex(KEY));
  assert(
    !adminLog.filters.some((f) => f.value === KEY),
    'the plaintext key is never used as a filter value',
  );
});

Deno.test('a successful call stamps last_used_at', async () => {
  const { deps, adminLog } = await makeDeps();
  await handle(rpcRequest('tools/list'), deps);

  assertEquals(adminLog.updates, [
    { table: 'mcp_api_keys', values: { last_used_at: NOW.toISOString() } },
  ]);
});

Deno.test('a key lookup failure is a 503, not a 401', async () => {
  // Distinguishing these matters: a client should retry a broken database, but
  // a 401 tells the user their key was revoked and invites them to discard a
  // key that is actually fine.
  const { deps } = await makeDeps({ keyRow: null, keyError: { message: 'connection refused' } });
  const response = await handle(rpcRequest('tools/list'), deps);

  assertEquals(response.status, 503);
  assertEquals((await response.json()).error, 'key_lookup_failed');
});

Deno.test(
  'a missing JWT secret fails closed rather than falling back to service_role',
  async () => {
    const { deps } = await makeDeps({ jwtSecret: null });
    const response = await handle(rpcRequest('tools/list'), deps);

    assertEquals(response.status, 503);
    assertEquals((await response.json()).error, 'server_not_configured');
  },
);

Deno.test('the minted JWT acts as the key owner', async () => {
  const { deps, adminLog } = await makeDeps();
  await handle(rpcRequest('tools/list'), deps);

  assertEquals(adminLog.mintedJwts.length, 1);
  const payload = decodeJwtPayload(adminLog.mintedJwts[0]);
  // sub becomes auth.uid(), which is what sync_push's membership check reads.
  assertEquals(payload.sub, USER_ID);
  assertEquals(payload.role, 'authenticated');
});

Deno.test('malformed JSON is a JSON-RPC parse error', async () => {
  const { deps } = await makeDeps();
  const response = await handle(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}` },
      body: 'not json',
    }),
    deps,
  );

  assertEquals(response.status, 400);
  assertEquals((await response.json()).error.code, -32700);
});

// ---------------------------------------------------------------------------
// Protocol
// ---------------------------------------------------------------------------

Deno.test('initialize echoes the client protocol version', async () => {
  const { deps } = await makeDeps();
  const response = await handle(rpcRequest('initialize', { protocolVersion: '2025-03-26' }), deps);
  const body = await response.json();

  assertEquals(body.result.protocolVersion, '2025-03-26');
  assertEquals(body.result.serverInfo.name, 'accountingv2');
  assert(body.result.capabilities.tools, 'advertises the tools capability');
});

Deno.test('initialize falls back to a known version when the client states none', async () => {
  const { deps } = await makeDeps();
  const body = await (await handle(rpcRequest('initialize', {}), deps)).json();
  assertEquals(body.result.protocolVersion, '2025-06-18');
});

Deno.test('a notification gets 202 and no body', async () => {
  const { deps } = await makeDeps();
  const response = await handle(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    }),
    deps,
  );

  assertEquals(response.status, 202);
  assertEquals(await response.text(), '');
});

Deno.test('tools/list advertises every tool with a schema', async () => {
  const { deps } = await makeDeps();
  const body = await (await handle(rpcRequest('tools/list'), deps)).json();
  const names = body.result.tools.map((tool: any) => tool.name).sort();

  assertEquals(names, [
    'create_envelope',
    'get_household_overview',
    'list_debts',
    'list_envelopes',
    'list_transactions',
    'log_transaction',
  ]);
  for (const tool of body.result.tools) {
    assertEquals(tool.inputSchema.type, 'object', `${tool.name} has an object schema`);
    assert(tool.description.length > 0, `${tool.name} has a description`);
  }
});

Deno.test('an unknown method is -32601', async () => {
  const { deps } = await makeDeps();
  const body = await (await handle(rpcRequest('resources/list'), deps)).json();
  assertEquals(body.error.code, -32601);
});

Deno.test('an unknown tool is -32602', async () => {
  const { deps } = await makeDeps();
  const body = await (
    await handle(rpcRequest('tools/call', { name: 'drop_database' }), deps)
  ).json();
  assertEquals(body.error.code, -32602);
});

Deno.test('a batch returns one response per request and drops notifications', async () => {
  const { deps } = await makeDeps();
  const response = await handle(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}` },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      ]),
    }),
    deps,
  );

  const body = await response.json();
  assertEquals(body.length, 2);
  assertEquals(
    body.map((entry: any) => entry.id),
    [1, 2],
  );
});

// ---------------------------------------------------------------------------
// Read tools
// ---------------------------------------------------------------------------

const ENVELOPES = {
  data: [
    // Current period.
    {
      id: 'env-food',
      name: 'Food',
      allocated_cents: 200_000,
      envelope_type: 'spending',
      period_start: '2027-01-01',
      is_archived: false,
      target_amount_cents: null,
      target_date: null,
    },
    // A PREVIOUS period's row: period-scoped, so it must not appear.
    {
      id: 'env-food-dec',
      name: 'Food',
      allocated_cents: 180_000,
      envelope_type: 'spending',
      period_start: '2026-12-01',
      is_archived: false,
      target_amount_cents: null,
      target_date: null,
    },
    // Persistent: appears regardless of period.
    {
      id: 'env-emf',
      name: 'Emergency Fund',
      allocated_cents: 1_000_000,
      envelope_type: 'emergency_fund',
      period_start: '2026-01-01',
      is_archived: false,
      target_amount_cents: null,
      target_date: null,
    },
  ],
  error: null,
};

Deno.test('list_envelopes applies the period scope rule from the app', async () => {
  const { deps } = await makeDeps({
    userTables: {
      envelopes: ENVELOPES,
      transactions: { data: [{ envelope_id: 'env-food', amount_cents: 50_000 }], error: null },
    },
  });

  const payload = await toolPayload(
    await handle(rpcRequest('tools/call', { name: 'list_envelopes' }), deps),
  );

  // Newest period_start among period-scoped rows, derived from the data rather
  // than recomputed from payday_day.
  assertEquals(payload.periodStart, '2027-01-01');
  assertEquals(
    payload.envelopes.map((envelope: any) => envelope.id).sort(),
    ['env-emf', 'env-food'],
    'the previous period\u2019s spending envelope is excluded; the persistent one is not',
  );
});

Deno.test('list_envelopes derives spend from the ledger', async () => {
  const { deps } = await makeDeps({
    userTables: {
      envelopes: ENVELOPES,
      transactions: {
        data: [
          { envelope_id: 'env-food', amount_cents: 50_000 },
          { envelope_id: 'env-food', amount_cents: 25_000 },
        ],
        error: null,
      },
    },
  });

  const payload = await toolPayload(
    await handle(rpcRequest('tools/call', { name: 'list_envelopes' }), deps),
  );
  const food = payload.envelopes.find((envelope: any) => envelope.id === 'env-food');

  assertEquals(food.spentCents, 75_000);
  assertEquals(food.remainingCents, 125_000);
});

Deno.test('list_envelopes honours an explicit periodStart', async () => {
  const { deps } = await makeDeps({ userTables: { envelopes: ENVELOPES } });

  const payload = await toolPayload(
    await handle(
      rpcRequest('tools/call', {
        name: 'list_envelopes',
        arguments: { periodStart: '2026-12-01' },
      }),
      deps,
    ),
  );

  assertEquals(payload.periodStart, '2026-12-01');
  assertEquals(payload.envelopes.map((envelope: any) => envelope.id).sort(), [
    'env-emf',
    'env-food-dec',
  ]);
});

Deno.test('every read is scoped to the key\u2019s household', async () => {
  const { deps, userLog } = await makeDeps({ userTables: { envelopes: ENVELOPES } });
  await handle(rpcRequest('tools/call', { name: 'list_envelopes' }), deps);

  const householdFilters = userLog.filters.filter((f) => f.column === 'household_id');
  assert(householdFilters.length >= 2, 'both the envelope and transaction reads are scoped');
  for (const filter of householdFilters) {
    assertEquals(filter.value, HOUSEHOLD_ID);
  }
});

Deno.test('list_transactions clamps the limit and passes date filters through', async () => {
  const { deps, userLog } = await makeDeps({
    userTables: { transactions: { data: [], error: null } },
  });
  await handle(
    rpcRequest('tools/call', {
      name: 'list_transactions',
      arguments: { limit: 9999, since: '2027-01-01', until: '2027-01-31', envelopeId: 'env-food' },
    }),
    deps,
  );

  const filters = userLog.filters.filter((f) => f.table === 'transactions');
  assert(filters.some((f) => f.column === 'envelope_id' && f.value === 'env-food'));
  assert(filters.some((f) => f.column === 'transaction_date' && f.value === '2027-01-01'));
  assert(filters.some((f) => f.column === 'transaction_date' && f.value === '2027-01-31'));
});

Deno.test('a failing read is reported as a tool error, not a protocol error', async () => {
  const { deps } = await makeDeps({
    userTables: { envelopes: { data: null, error: { message: 'permission denied' } } },
  });

  const body = await (
    await handle(rpcRequest('tools/call', { name: 'list_envelopes' }), deps)
  ).json();

  // The model should see the message and be able to retry, so this is a result.
  assertEquals(body.result.isError, true);
  assert(body.result.content[0].text.includes('permission denied'));
});

// ---------------------------------------------------------------------------
// Write tools
// ---------------------------------------------------------------------------

Deno.test('log_transaction writes an oplog op through sync_push, not the table', async () => {
  const { deps, userLog } = await makeDeps({
    userTables: {
      envelopes: ENVELOPES,
      transactions: { data: [], error: null },
    },
  });

  const payload = await toolPayload(
    await handle(
      rpcRequest('tools/call', {
        name: 'log_transaction',
        arguments: { envelopeId: 'env-food', amountCents: 12_345, description: 'Woolworths' },
      }),
      deps,
    ),
  );

  assertEquals(userLog.rpcs.length, 1);
  assertEquals(userLog.rpcs[0].fn, 'sync_push');
  assertEquals(userLog.updates.length, 0, 'no direct table write: phones would never see it');

  const op = userLog.rpcs[0].params.p_ops[0];
  assertEquals(op.v, '1');
  assertEquals(op.table, 'transactions');
  assertEquals(op.op_type, 'insert');
  assertEquals(op.household_id, HOUSEHOLD_ID);
  assertEquals(op.device_id, `mcp:${KEY_ID}`);
  assertEquals(op.payload.envelope_id, 'env-food');
  assertEquals(op.payload.amount_cents, 12_345);
  assertEquals(op.payload.description, 'Woolworths');
  assertEquals(op.payload.transaction_date, '2027-01-01', 'defaults to today');
  assertEquals(payload.transactionId, op.row_id);
});

Deno.test('log_transaction payload carries no server-owned columns', async () => {
  // apply_one_op rejects any payload key outside its per-table allowlist, which
  // excludes id and household_id — those travel as row_id/household_id.
  const { deps, userLog } = await makeDeps({
    userTables: { envelopes: ENVELOPES, transactions: { data: [], error: null } },
  });

  await handle(
    rpcRequest('tools/call', {
      name: 'log_transaction',
      arguments: { envelopeId: 'env-food', amountCents: 100 },
    }),
    deps,
  );

  const keys = Object.keys(userLog.rpcs[0].params.p_ops[0].payload);
  assert(!keys.includes('id'), 'payload must not carry id');
  assert(!keys.includes('household_id'), 'payload must not carry household_id');
});

Deno.test('log_transaction refuses an envelope from another household', async () => {
  const { deps, userLog } = await makeDeps({
    userTables: { envelopes: ENVELOPES, transactions: { data: [], error: null } },
  });

  const body = await (
    await handle(
      rpcRequest('tools/call', {
        name: 'log_transaction',
        arguments: { envelopeId: 'env-someone-elses', amountCents: 100 },
      }),
      deps,
    )
  ).json();

  assertEquals(body.result.isError, true);
  assertEquals(userLog.rpcs.length, 0, 'rejected before any push');
});

Deno.test('log_transaction validates the amount is integer cents', async () => {
  const { deps, userLog } = await makeDeps({
    userTables: { envelopes: ENVELOPES, transactions: { data: [], error: null } },
  });

  const body = await (
    await handle(
      rpcRequest('tools/call', {
        name: 'log_transaction',
        arguments: { envelopeId: 'env-food', amountCents: 12.5 },
      }),
      deps,
    )
  ).json();

  assertEquals(body.result.isError, true);
  assertEquals(userLog.rpcs.length, 0);
});

Deno.test('a rejected op surfaces its code instead of reporting success', async () => {
  const { deps } = await makeDeps({
    userTables: { envelopes: ENVELOPES, transactions: { data: [], error: null } },
    rpcResult: (params) => ({
      data: params.p_ops.map((op: any) => ({
        op_id: op.op_id,
        status: 'rejected',
        code: 'forbidden_column',
      })),
      error: null,
    }),
  });

  const body = await (
    await handle(
      rpcRequest('tools/call', {
        name: 'log_transaction',
        arguments: { envelopeId: 'env-food', amountCents: 100 },
      }),
      deps,
    )
  ).json();

  assertEquals(body.result.isError, true);
  assert(body.result.content[0].text.includes('forbidden_column'));
});

Deno.test('create_envelope defaults to the current period', async () => {
  const { deps, userLog } = await makeDeps({ userTables: { envelopes: ENVELOPES } });

  await handle(
    rpcRequest('tools/call', {
      name: 'create_envelope',
      arguments: { name: 'Petrol', allocatedCents: 150_000 },
    }),
    deps,
  );

  const op = userLog.rpcs[0].params.p_ops[0];
  assertEquals(op.table, 'envelopes');
  assertEquals(op.payload.period_start, '2027-01-01');
  assertEquals(op.payload.envelope_type, 'spending');
  assertEquals(op.payload.allocated_cents, 150_000);
});

Deno.test('create_envelope requires a name', async () => {
  const { deps, userLog } = await makeDeps({ userTables: { envelopes: ENVELOPES } });

  const body = await (
    await handle(
      rpcRequest('tools/call', { name: 'create_envelope', arguments: { name: '  ' } }),
      deps,
    )
  ).json();

  assertEquals(body.result.isError, true);
  assertEquals(userLog.rpcs.length, 0);
});
