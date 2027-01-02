// deno-lint-ignore-file no-explicit-any
import { createClient } from 'jsr:@supabase/supabase-js@2.103.0';
import { sha256Hex } from './jwt.ts';

/**
 * mcp — a remote Model Context Protocol server for this household's budget.
 *
 * Lets an MCP client (Claude Code, claude.ai) read the budget and record
 * spending, so an assistant can do what the app does without screenshots or
 * copy-paste.
 *
 * ── Why an API key, and why the phone mints it ──────────────────────────────
 * An HTTP client cannot run Supabase email/password auth. The phone, which IS
 * signed in, generates a 256-bit key, stores only its SHA-256 in
 * public.mcp_api_keys (migration 0021), and shows the plaintext once for the
 * user to paste into their MCP client. Revocation is one UPDATE from the
 * phone. Nothing here can mint a key: this endpoint only verifies one.
 *
 * ── Why writes go through public.mcp_sync_push ──────────────────────────────
 * public.sync_push authorizes each op with
 * private.is_household_member(auth.uid()), and a service-role caller has
 * auth.uid() = NULL, so every op would be rejected — the write path simply does
 * not exist for service_role.
 *
 * This file used to solve that by signing its own HS256 token with the
 * project's JWT secret. That works only while the project keeps a symmetric
 * secret: when Supabase rotates it to asymmetric signing keys, every write here
 * fails and the failure looks like a permissions bug. So the claims are now set
 * inside public.mcp_sync_push instead. It takes the key's SHA-256 digest,
 * resolves the user and household from it, refuses any op naming a different
 * household, and then calls public.sync_push — so authorisation still runs
 * through sync_push's own membership check, there is no signing secret anywhere
 * in the path, and no secret to configure.
 *
 * READS, by contrast, run on the service-role client and are NOT protected by
 * RLS: every query must filter on identity.householdId itself. That is the one
 * thing a change here could quietly break, so the test 'every read is scoped to
 * the key's household' exists to catch it.
 *
 * ── Why writes go through sync_push and never straight to the tables ────────
 * This app is offline-first: phones converge by draining public.oplog via
 * sync_pull. A direct INSERT into public.transactions would write no oplog
 * row, so the phones would never see it — the data would exist on the server
 * and nowhere else, and the next phone-side edit of the same envelope would
 * diverge. Every mutation here is therefore a WireOp pushed through
 * public.sync_push, exactly as a device does it.
 *
 * ── Deployment ─────────────────────────────────────────────────────────────
 *   supabase functions deploy mcp --no-verify-jwt
 *
 * --no-verify-jwt is required and is NOT a weakening: the platform's own gate
 * only understands Supabase user JWTs, and MCP clients present an API key.
 * This file rejects every unauthenticated request itself (401 + the
 * WWW-Authenticate header the MCP spec expects). There is no secret to set.
 */

export type HandleDeps = {
  // `any` for client types so the generic Supabase client works without
  // generated DB types — matches delete-account / extract-slip.
  createAdminClient: () => any;
  now: () => Date;
  /** op_id/row_id generator (must be a UUID — the oplog casts it). */
  newId: () => string;
};

/** Plaintext keys carry this marker so an obviously-wrong token costs no query. */
export const KEY_PREFIX = 'accv2_mcp_';

const SERVER_NAME = 'accountingv2';
const SERVER_VERSION = '1.0.0';
/** Returned when the client states no version, or one this server cannot speak. */
const FALLBACK_PROTOCOL_VERSION = '2025-06-18';

/**
 * The MCP revisions this server actually implements. Echoing whatever the
 * client asked for is not harmless: a client asking for a future revision would
 * be told the server speaks it, and would then fail on whatever changed in it.
 * The MCP lifecycle says to answer with a version the server DOES support, and
 * let the client decide whether it can work with that.
 */
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type, mcp-protocol-version',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

/**
 * Envelope types re-created every budget period, mirroring
 * src/data/local/balances/EnvelopeBalanceQuery.ts. Their row id is already
 * period-specific, so a plain sum of their transactions is period-correct.
 */
const PERIOD_SCOPED_TYPES = ['spending', 'income', 'utility'];
/** Types that keep one row across periods; their balance is all-time. */
const PERSISTENT_TYPES = ['sinking_fund', 'emergency_fund', 'savings', 'baby_step'];

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', ...extraHeaders },
  });
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof (error as any).message === 'string') return (error as any).message;
  return String(error);
}

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

export interface KeyIdentity {
  keyId: string;
  userId: string;
  householdId: string;
  /**
   * The key's SHA-256 digest. public.mcp_sync_push authorises a write by this
   * digest, so the identity must carry it; the plaintext is never retained.
   */
  keyHash: string;
}

function bearerToken(req: Request): string | null {
  const header = req.headers.get('Authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

/**
 * Resolve an API key to its owner, or null. Revoked keys resolve to null, so
 * revocation takes effect on the next request with no cache to invalidate.
 *
 * `last_used_at` is bumped best-effort: the user wants to see which key is
 * live, but failing to record that must never fail the call.
 */
export async function resolveKey(deps: HandleDeps, token: string): Promise<KeyIdentity | null> {
  if (!token.startsWith(KEY_PREFIX)) return null;

  const keyHash = await sha256Hex(token);
  const admin = deps.createAdminClient();
  const { data, error } = await admin
    .from('mcp_api_keys')
    .select('id, user_id, household_id, revoked_at')
    .eq('key_hash', keyHash)
    .maybeSingle();

  // A lookup that FAILED is not the same as a key that is invalid: answering
  // 401 to a database outage tells the user their key was revoked and invites
  // them to throw away a perfectly good one. Propagate so handle() says 503.
  if (error) throw new Error(`key lookup failed: ${errorMessage(error)}`);
  if (!data || data.revoked_at) return null;

  // Removal is not revocation. Writes already fail for a removed member --
  // sync_push checks private.is_household_member -- but READS run on the
  // service-role client with RLS bypassed, filtered only by household_id, so
  // without this check a member who left or was removed would keep returning
  // the household's full financial history indefinitely from their old key.
  // Nothing in the remove-member or leave path touches mcp_api_keys, so the
  // read path has to re-check membership itself, on every request.
  const { data: membership, error: membershipError } = await admin
    .from('household_members')
    .select('id')
    .eq('household_id', data.household_id)
    .eq('user_id', data.user_id)
    .is('deleted_at', null)
    .maybeSingle();

  // As with the key lookup: a failed check is not a failed membership.
  if (membershipError) {
    throw new Error(`membership check failed: ${errorMessage(membershipError)}`);
  }
  if (!membership) return null;

  try {
    await admin
      .from('mcp_api_keys')
      .update({ last_used_at: deps.now().toISOString() })
      .eq('id', data.id);
  } catch {
    // Non-fatal by design.
  }

  return { keyId: data.id, userId: data.user_id, householdId: data.household_id, keyHash };
}

// ---------------------------------------------------------------------------
// Oplog writes
// ---------------------------------------------------------------------------

interface WireOp {
  v: '1';
  op_id: string;
  household_id: string;
  table: string;
  row_id: string;
  op_type: 'insert' | 'update' | 'delete' | 'increment';
  payload: Record<string, unknown>;
  device_id: string;
  actor_user_id: string | null;
  client_created_at: string;
}

function buildOp(
  deps: HandleDeps,
  identity: KeyIdentity,
  table: string,
  rowId: string,
  opType: WireOp['op_type'],
  payload: Record<string, unknown>,
): WireOp {
  return {
    v: '1',
    op_id: deps.newId(),
    household_id: identity.householdId,
    table,
    row_id: rowId,
    op_type: opType,
    payload,
    // One synthetic device per key, so the oplog shows which MCP client wrote
    // a row and revoking a key leaves an attributable trail.
    device_id: `mcp:${identity.keyId}`,
    // Sent for wire completeness only: migration 0005 makes the server write
    // oplog.actor_user_id from auth.uid(), never from this field, so a client
    // cannot attribute its writes to anyone else.
    actor_user_id: identity.userId,
    client_created_at: deps.now().toISOString(),
  };
}

/**
 * Push ops and surface any rejection verbatim — silent partial writes are worse
 * than an error.
 *
 * public.mcp_sync_push resolves the user from the key digest, sets
 * request.jwt.claims to that user, and calls public.sync_push, so authorisation
 * still runs through sync_push's own private.is_household_member(auth.uid())
 * check. Going through it rather than minting a JWT here means no signing
 * secret is in the path at all, and nothing breaks when the project rotates to
 * asymmetric JWT signing keys. It additionally refuses any op naming a
 * household other than the key's own.
 */
async function pushOps(db: any, identity: KeyIdentity, ops: WireOp[]): Promise<void> {
  const { data, error } = await db.rpc('mcp_sync_push', {
    p_key_hash: identity.keyHash,
    p_ops: ops,
  });
  if (error) throw new Error(`sync_push failed: ${errorMessage(error)}`);

  const rejected = (data ?? []).filter((result: any) => result?.status !== 'applied');
  if (rejected.length > 0) {
    throw new Error(
      `sync_push rejected ${rejected.length} op(s): ${rejected
        .map((result: any) => result.code ?? 'unknown')
        .join(', ')}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

interface ToolContext {
  deps: HandleDeps;
  identity: KeyIdentity;
  /**
   * Service-role client. Reads are NOT protected by RLS here: every query must
   * filter on ctx.identity.householdId itself. The test 'every read is scoped
   * to the key's household' is what holds that line.
   */
  db: any;
}

interface ToolDefinition {
  description: string;
  inputSchema: Record<string, unknown>;
  run: (args: Record<string, any>, ctx: ToolContext) => Promise<unknown>;
}

function requireString(args: Record<string, any>, name: string): string {
  const value = args[name];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name} is required`);
  }
  return value.trim();
}

function requireInteger(args: Record<string, any>, name: string): number {
  const value = args[name];
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(`${name} must be an integer number of cents`);
  }
  return value;
}

/** YYYY-MM-DD, matching how the app stores transaction_date/period_start. */
function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * PostgREST caps every response at `max_rows` (1000, supabase/config.toml) and
 * truncates SILENTLY — no error, no flag. A query that sums rows therefore
 * under-reports once a household passes the cap, which is worse than failing:
 * the assistant would report money as available that is already spent. This is
 * the same hazard RestoreService documents as SYNC-9, handled the same way.
 *
 * Pages until a short page arrives, so the caller always gets every row.
 *
 * The caller MUST give the builder a unique order. Offset paging over an
 * unordered query is not just untidy: Postgres makes no promise about row order
 * between statements, so consecutive pages can overlap or skip rows entirely
 * and the totals come out wrong in a way .range() alone does not fix.
 */
async function fetchAllRows(build: () => any, pageSize = 1000): Promise<any[]> {
  const rows: any[] = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await build().range(from, from + pageSize - 1);
    if (error) throw new Error(errorMessage(error));
    const page = data ?? [];
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}

async function selectEnvelopes(ctx: ToolContext): Promise<any[]> {
  return await fetchAllRows(() =>
    ctx.db
      .from('envelopes')
      .select(
        'id, name, allocated_cents, envelope_type, period_start, is_archived, target_amount_cents, target_date',
      )
      .eq('household_id', ctx.identity.householdId)
      .is('deleted_at', null)
      // Unique and total, so the pages below partition the rows exactly once.
      .order('id', { ascending: true }),
  );
}

/**
 * The period to report on when the caller names none: the newest
 * `period_start` among period-scoped envelopes.
 *
 * Deliberately data-derived rather than recomputed from payday_day. The app
 * creates a period's envelopes when that period opens (BudgetPeriodEngine owns
 * that rule), so the newest period_start present IS the current period — and
 * re-deriving the rule here is how the two would silently drift apart.
 */
function latestPeriodStart(envelopes: any[]): string | null {
  const periods = envelopes
    .filter((envelope) => PERIOD_SCOPED_TYPES.includes(envelope.envelope_type))
    .map((envelope) => envelope.period_start as string)
    .sort();
  return periods.length > 0 ? periods[periods.length - 1] : null;
}

function inScope(envelope: any, periodStart: string | null): boolean {
  if (PERSISTENT_TYPES.includes(envelope.envelope_type)) return true;
  return periodStart !== null && envelope.period_start === periodStart;
}

const TOOLS: Record<string, ToolDefinition> = {
  list_envelopes: {
    description:
      'List the budget envelopes for a period with allocated, spent and remaining amounts in cents. ' +
      'Spend is derived from the transaction ledger, the same way the app derives it. ' +
      'Omit periodStart for the current period.',
    inputSchema: {
      type: 'object',
      properties: {
        periodStart: {
          type: 'string',
          description: 'Period start date, YYYY-MM-DD. Defaults to the latest period.',
        },
      },
    },
    run: async (args, ctx) => {
      const envelopes = await selectEnvelopes(ctx);
      const periodStart =
        typeof args.periodStart === 'string' && args.periodStart.trim() !== ''
          ? args.periodStart.trim()
          : latestPeriodStart(envelopes);

      const scoped = envelopes.filter((envelope) => inScope(envelope, periodStart));

      // Scoped to the envelopes actually being reported AND paged: without the
      // paging this silently summed only the first max_rows transactions.
      const scopedIds = scoped.map((envelope) => envelope.id);
      const transactions =
        scopedIds.length === 0
          ? []
          : await fetchAllRows(() =>
              ctx.db
                .from('transactions')
                .select('envelope_id, amount_cents')
                .eq('household_id', ctx.identity.householdId)
                .in('envelope_id', scopedIds)
                .is('deleted_at', null)
                .order('id', { ascending: true }),
            );

      const spendByEnvelope = new Map<string, number>();
      for (const transaction of transactions) {
        spendByEnvelope.set(
          transaction.envelope_id,
          (spendByEnvelope.get(transaction.envelope_id) ?? 0) + (transaction.amount_cents ?? 0),
        );
      }

      return {
        periodStart,
        envelopes: scoped.map((envelope) => {
          const spentCents = spendByEnvelope.get(envelope.id) ?? 0;
          return {
            id: envelope.id,
            name: envelope.name,
            envelopeType: envelope.envelope_type,
            periodStart: envelope.period_start,
            isArchived: envelope.is_archived,
            allocatedCents: envelope.allocated_cents,
            spentCents,
            remainingCents: envelope.allocated_cents - spentCents,
            targetAmountCents: envelope.target_amount_cents,
            targetDate: envelope.target_date,
          };
        }),
      };
    },
  },

  list_transactions: {
    description: 'List recorded transactions, newest first. Amounts are in cents.',
    inputSchema: {
      type: 'object',
      properties: {
        envelopeId: { type: 'string', description: 'Only transactions in this envelope.' },
        since: {
          type: 'string',
          description: 'Earliest transaction_date, YYYY-MM-DD (inclusive).',
        },
        until: { type: 'string', description: 'Latest transaction_date, YYYY-MM-DD (inclusive).' },
        limit: { type: 'number', description: 'Maximum rows, 1-200. Default 50.' },
      },
    },
    run: async (args, ctx) => {
      const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 200);
      let query = ctx.db
        .from('transactions')
        .select(
          'id, envelope_id, amount_cents, payee, description, transaction_date, is_business_expense, slip_id',
        )
        .eq('household_id', ctx.identity.householdId)
        .is('deleted_at', null)
        .order('transaction_date', { ascending: false })
        .limit(limit);

      if (typeof args.envelopeId === 'string' && args.envelopeId !== '') {
        query = query.eq('envelope_id', args.envelopeId);
      }
      if (typeof args.since === 'string' && args.since !== '')
        query = query.gte('transaction_date', args.since);
      if (typeof args.until === 'string' && args.until !== '')
        query = query.lte('transaction_date', args.until);

      const { data, error } = await query;
      if (error) throw new Error(errorMessage(error));

      return {
        transactions: (data ?? []).map((row: any) => ({
          id: row.id,
          envelopeId: row.envelope_id,
          amountCents: row.amount_cents,
          payee: row.payee,
          description: row.description,
          transactionDate: row.transaction_date,
          isBusinessExpense: row.is_business_expense,
          fromSlipScan: row.slip_id !== null,
        })),
      };
    },
  },

  list_debts: {
    description:
      'List the household debts with balances in cents, smallest balance first (debt-snowball order).',
    inputSchema: { type: 'object', properties: {} },
    run: async (_args, ctx) => {
      // The description promises smallest-balance-first. Postgres returns rows
      // in no guaranteed order without ORDER BY, so without this the tool was
      // free to hand the AI a larger debt first and call it the snowball order.
      const { data, error } = await ctx.db
        .from('debts')
        .select('*')
        .eq('household_id', ctx.identity.householdId)
        .is('deleted_at', null)
        .order('outstanding_balance_cents', { ascending: true })
        .order('id', { ascending: true });
      if (error) throw new Error(errorMessage(error));
      return { debts: data ?? [] };
    },
  },

  get_household_overview: {
    description:
      'The household itself: name, payday day, baby-step progress and the latest financial score. ' +
      'Start here for "how are we doing?" questions.',
    inputSchema: { type: 'object', properties: {} },
    run: async (_args, ctx) => {
      const [household, babySteps, score] = await Promise.all([
        ctx.db
          .from('households')
          .select('id, name, payday_day, user_level')
          .eq('id', ctx.identity.householdId)
          .maybeSingle(),
        ctx.db
          .from('baby_steps')
          .select('*')
          .eq('household_id', ctx.identity.householdId)
          .is('deleted_at', null),
        ctx.db
          .from('score_history')
          .select('*')
          .eq('household_id', ctx.identity.householdId)
          .order('created_at', { ascending: false })
          .limit(1),
      ]);

      for (const result of [household, babySteps, score]) {
        if (result.error) throw new Error(errorMessage(result.error));
      }

      return {
        household: household.data,
        babySteps: babySteps.data ?? [],
        latestScore: (score.data ?? [])[0] ?? null,
      };
    },
  },

  log_transaction: {
    description:
      'Record spending against an envelope. Amount is in cents and positive for money out. ' +
      'Writes through the same sync path the phones use, so it appears on every device.',
    inputSchema: {
      type: 'object',
      properties: {
        envelopeId: { type: 'string', description: 'Envelope id from list_envelopes.' },
        amountCents: { type: 'number', description: 'Integer cents. Positive for spending.' },
        description: { type: 'string', description: 'What it was for.' },
        payee: { type: 'string', description: 'Who was paid.' },
        date: {
          type: 'string',
          description: 'transaction_date, YYYY-MM-DD. Defaults to today (UTC).',
        },
        isBusinessExpense: { type: 'boolean' },
      },
      required: ['envelopeId', 'amountCents'],
    },
    run: async (args, ctx) => {
      const envelopeId = requireString(args, 'envelopeId');
      const amountCents = requireInteger(args, 'amountCents');

      // Reject an unknown envelope here rather than letting sync_push fail on
      // the foreign key: the AI gets an actionable message, not a constraint name.
      const envelopes = await selectEnvelopes(ctx);
      const envelope = envelopes.find((candidate) => candidate.id === envelopeId);
      if (!envelope) throw new Error(`No envelope ${envelopeId} in this household`);

      const nowIso = ctx.deps.now().toISOString();
      const rowId = ctx.deps.newId();
      const op = buildOp(ctx.deps, ctx.identity, 'transactions', rowId, 'insert', {
        envelope_id: envelopeId,
        amount_cents: amountCents,
        description: typeof args.description === 'string' ? args.description : null,
        payee: typeof args.payee === 'string' ? args.payee : null,
        // The server column is a date string, not a timestamp: "today" is UTC
        // here, which can differ from the user's local day near midnight.
        transaction_date:
          typeof args.date === 'string' && args.date !== '' ? args.date : isoDate(ctx.deps.now()),
        is_business_expense: args.isBusinessExpense === true,
        created_at: nowIso,
        updated_at: nowIso,
      });

      await pushOps(ctx.db, ctx.identity, [op]);
      return { transactionId: rowId, envelopeId, amountCents, envelopeName: envelope.name };
    },
  },

  create_envelope: {
    description:
      'Create a budget envelope. Omit periodStart to put it in the current period. ' +
      'Writes through the sync path, so it appears on every device.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        allocatedCents: { type: 'number', description: 'Integer cents to allocate. Default 0.' },
        envelopeType: {
          type: 'string',
          enum: [
            'spending',
            'savings',
            'emergency_fund',
            'baby_step',
            'utility',
            'income',
            'sinking_fund',
          ],
          description: 'Default spending.',
        },
        periodStart: { type: 'string', description: 'YYYY-MM-DD. Defaults to the current period.' },
      },
      required: ['name'],
    },
    run: async (args, ctx) => {
      const name = requireString(args, 'name');
      const allocatedCents =
        args.allocatedCents === undefined ? 0 : requireInteger(args, 'allocatedCents');
      const envelopeType = typeof args.envelopeType === 'string' ? args.envelopeType : 'spending';

      const envelopes = await selectEnvelopes(ctx);

      // The household may hold only ONE active emergency fund. There is no
      // server-side uniqueness for it -- only a local unique index
      // (0013_emf_unique.sql) -- and SyncEngine.applyOne applies pulled inserts
      // with INSERT OR IGNORE. So a second one would be accepted here, written
      // to the oplog, and then silently dropped by every phone: present on the
      // server and in later MCP reads, absent on every device. That is exactly
      // the divergence routing writes through the oplog exists to prevent, so
      // it has to be refused here, as CreateEnvelopeUseCase refuses it.
      if (envelopeType === 'emergency_fund') {
        const existing = envelopes.find(
          (envelope) => envelope.envelope_type === 'emergency_fund' && !envelope.is_archived,
        );
        if (existing) {
          throw new Error(
            'This household already has an active emergency fund envelope. ' +
              'Only one is allowed, so this one was not created.',
          );
        }
      }

      const periodStart =
        typeof args.periodStart === 'string' && args.periodStart.trim() !== ''
          ? args.periodStart.trim()
          : (latestPeriodStart(envelopes) ?? isoDate(ctx.deps.now()));

      // Must match CreateEnvelopeUseCase: every savings or emergency-fund
      // envelope the app creates is savings-locked. Hardcoding false produced a
      // savings envelope that breaks an invariant every phone-created one
      // holds -- and then syncs that row to every device.
      const isSavingsLocked = envelopeType === 'savings' || envelopeType === 'emergency_fund';

      const nowIso = ctx.deps.now().toISOString();
      const rowId = ctx.deps.newId();
      const op = buildOp(ctx.deps, ctx.identity, 'envelopes', rowId, 'insert', {
        name,
        allocated_cents: allocatedCents,
        envelope_type: envelopeType,
        period_start: periodStart,
        is_savings_locked: isSavingsLocked,
        is_archived: false,
        created_at: nowIso,
        updated_at: nowIso,
      });

      await pushOps(ctx.db, ctx.identity, [op]);
      return { envelopeId: rowId, name, envelopeType, periodStart, allocatedCents };
    },
  },
};

// ---------------------------------------------------------------------------
// JSON-RPC / MCP protocol
// ---------------------------------------------------------------------------

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, any>;
}

function rpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function rpcResult(id: string | number | null, result: unknown) {
  return { jsonrpc: '2.0', id, result };
}

function toolList() {
  return Object.entries(TOOLS).map(([name, tool]) => ({
    name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));
}

async function dispatch(
  request: JsonRpcRequest,
  identity: KeyIdentity,
  deps: HandleDeps,
  db: any,
): Promise<unknown | null> {
  const id = request.id ?? null;
  const method = request.method ?? '';

  // Notifications carry no id and take no response (MCP/JSON-RPC 2.0).
  if (request.id === undefined || request.id === null) {
    if (method.startsWith('notifications/')) return null;
  }

  switch (method) {
    case 'initialize': {
      const requested = request.params?.protocolVersion;
      const negotiated =
        typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : FALLBACK_PROTOCOL_VERSION;
      return rpcResult(id, {
        protocolVersion: negotiated,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: toolList() });
    case 'tools/call': {
      const name = request.params?.name;
      const tool = typeof name === 'string' ? TOOLS[name] : undefined;
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${String(name)}`);

      try {
        const output = await tool.run(request.params?.arguments ?? {}, {
          deps,
          identity,
          db,
        });
        return rpcResult(id, {
          // Text content, because not every MCP client reads structuredContent.
          content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
          structuredContent: output,
        });
      } catch (error) {
        // A tool that fails is a tool result, not a protocol error — the model
        // should see the message and be able to retry with different arguments.
        return rpcResult(id, {
          content: [{ type: 'text', text: `Error: ${errorMessage(error)}` }],
          isError: true,
        });
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

export async function handle(req: Request, deps: HandleDeps): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== 'POST') {
    // No SSE stream: this server is request/response only, which Streamable
    // HTTP permits. GET would otherwise look like an open notification channel.
    return jsonResponse(405, { error: 'method_not_allowed' }, { Allow: 'POST, OPTIONS' });
  }

  const token = bearerToken(req);
  if (!token) {
    return jsonResponse(401, { error: 'missing_api_key' }, { 'WWW-Authenticate': 'Bearer' });
  }

  let identity: KeyIdentity | null;
  try {
    identity = await resolveKey(deps, token);
  } catch (error) {
    console.error('mcp key lookup failed', errorMessage(error));
    return jsonResponse(503, { error: 'key_lookup_failed' });
  }
  if (!identity) {
    // Same answer for unknown, malformed and revoked keys: a caller holding a
    // bad key learns nothing about which keys exist.
    return jsonResponse(401, { error: 'invalid_api_key' }, { 'WWW-Authenticate': 'Bearer' });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonResponse(400, rpcError(null, -32700, 'Parse error'));
  }

  // Service-role client. Every read below filters on identity.householdId
  // itself, and every write goes through public.mcp_sync_push, which re-derives
  // the user from the key digest and runs sync_push's own membership check.
  const db = deps.createAdminClient();

  const requests: JsonRpcRequest[] = Array.isArray(body) ? body : [body as JsonRpcRequest];
  if (
    requests.length === 0 ||
    requests.some((entry) => entry === null || typeof entry !== 'object')
  ) {
    return jsonResponse(400, rpcError(null, -32600, 'Invalid Request'));
  }

  const responses: unknown[] = [];
  for (const request of requests) {
    try {
      const response = await dispatch(request, identity, deps, db);
      if (response !== null) responses.push(response);
    } catch (error) {
      console.error('mcp dispatch failed', errorMessage(error));
      responses.push(rpcError(request.id ?? null, -32603, 'Internal error'));
    }
  }

  // An all-notification batch gets 202 with no body, per JSON-RPC 2.0.
  if (responses.length === 0) return new Response(null, { status: 202, headers: CORS_HEADERS });

  return jsonResponse(200, Array.isArray(body) ? responses : responses[0]);
}

function defaultDeps(): HandleDeps {
  const url = Deno.env.get('SUPABASE_URL') ?? '';
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

  return {
    createAdminClient: () => createClient(url, serviceKey, { auth: { persistSession: false } }),
    now: () => new Date(),
    newId: () => crypto.randomUUID(),
  };
}

if (import.meta.main) {
  Deno.serve((req) => handle(req, defaultDeps()));
}
