/**
 * McpApiKeyService — issue, list and revoke the API keys that let an MCP
 * client (Claude Code, claude.ai) reach this household's budget through the
 * `mcp` edge function.
 *
 * ── Why the phone mints the key ────────────────────────────────────────────
 * An HTTP client cannot run Supabase email/password auth, cannot rotate a
 * refresh token and cannot re-prompt for a password. The phone IS signed in,
 * so it generates the secret, stores only its SHA-256 digest in
 * public.mcp_api_keys (migration 0021) and shows the plaintext once. Nothing
 * on the server can recover the plaintext, and nothing here stores it.
 *
 * ── Why these writes do NOT go through the oplog ───────────────────────────
 * Every other write in this app is an op drained through public.sync_push, so
 * that offline devices converge. `mcp_api_keys` is deliberately NOT in
 * private.apply_one_op's table allowlist: a key is a credential for one person
 * on one machine, not shared household state, and replicating its digest to
 * every device would widen the blast radius of a stolen phone for no benefit.
 * These are therefore direct, RLS-protected writes on the authenticated
 * client. The column-level grants in migration 0021 are what keep that safe:
 * `authenticated` may INSERT a digest but may never SELECT or UPDATE one, so a
 * stolen session cannot read a key back or re-point an existing key at a new
 * secret.
 */

/** Plaintext keys carry this marker; the edge function rejects anything else. */
export const MCP_KEY_PREFIX = 'accv2_mcp_';

/**
 * 32 bytes = 256 bits of CSPRNG output. This is why the server stores a plain
 * SHA-256 rather than bcrypt/argon2: there is no dictionary to run against a
 * random 256-bit string, and a work factor would only tax the lookup that
 * happens on every MCP request.
 */
export const MCP_KEY_BYTES = 32;

/**
 * How much of the plaintext is stored alongside the digest so the user can
 * tell one key from another after the plaintext is gone. Never enough to
 * reconstruct the key, and within the 24-character CHECK on key_prefix.
 */
const PREFIX_SAMPLE_CHARS = MCP_KEY_PREFIX.length + 8;

export interface McpApiKeySummary {
  id: string;
  label: string;
  keyPrefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

/** The one moment the plaintext exists outside the user's MCP client. */
export interface IssuedMcpApiKey {
  /** Show once, never persist. */
  plaintext: string;
  summary: McpApiKeySummary;
}

/**
 * The slice of the Supabase client this service uses. Narrow on purpose: a
 * test supplies a plain object rather than a mock of the whole SDK.
 */
export interface McpApiKeyClient {
  from: (table: string) => {
    insert: (row: Record<string, unknown>) => Promise<{ error: { message: string } | null }>;
    select: (columns: string) => {
      order: (
        column: string,
        options: { ascending: boolean },
      ) => Promise<{ data: Record<string, unknown>[] | null; error: { message: string } | null }>;
    };
    update: (values: Record<string, unknown>) => {
      eq: (column: string, value: unknown) => Promise<{ error: { message: string } | null }>;
    };
  };
}

export interface McpApiKeyServiceDeps {
  client: McpApiKeyClient;
  /** Cryptographically secure bytes. expo-crypto's getRandomBytesAsync. */
  randomBytes: (byteCount: number) => Promise<Uint8Array>;
  /** Lowercase hex SHA-256. expo-crypto's digestStringAsync. */
  sha256Hex: (input: string) => Promise<string>;
  newId: () => string;
  now: () => Date;
}

function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

export class McpApiKeyService {
  constructor(private readonly deps: McpApiKeyServiceDeps) {}

  /**
   * Generate a key, store only its digest, and hand back the plaintext.
   *
   * The plaintext is returned and never written anywhere by this method — not
   * to the database, not to a log. If the caller loses it, the key is dead and
   * the user issues another; that is the intended failure mode.
   */
  async issue(input: {
    label: string;
    householdId: string;
    userId: string;
  }): Promise<IssuedMcpApiKey> {
    const label = input.label.trim();
    if (label === '') throw new Error('Give the key a name so you can tell it apart later.');

    const plaintext = MCP_KEY_PREFIX + toHex(await this.deps.randomBytes(MCP_KEY_BYTES));
    const keyHash = (await this.deps.sha256Hex(plaintext)).toLowerCase();

    // The server's CHECK rejects anything that is not hex SHA-256. Catching it
    // here turns a constraint violation into a message that says what is wrong.
    if (!/^[0-9a-f]{64}$/.test(keyHash)) {
      throw new Error('Could not hash the new key on this device.');
    }

    const id = this.deps.newId();
    const keyPrefix = plaintext.slice(0, PREFIX_SAMPLE_CHARS);

    const { error } = await this.deps.client.from('mcp_api_keys').insert({
      id,
      user_id: input.userId,
      household_id: input.householdId,
      label,
      key_prefix: keyPrefix,
      key_hash: keyHash,
    });
    if (error) throw new Error(error.message);

    return {
      plaintext,
      summary: {
        id,
        label,
        keyPrefix,
        createdAt: this.deps.now().toISOString(),
        lastUsedAt: null,
        revokedAt: null,
      },
    };
  }

  /**
   * The user's own keys, newest first. `key_hash` is deliberately absent from
   * the column list: `authenticated` has no SELECT grant on it, so asking for
   * it would fail the whole query.
   */
  async list(): Promise<McpApiKeySummary[]> {
    const { data, error } = await this.deps.client
      .from('mcp_api_keys')
      .select('id, label, key_prefix, created_at, last_used_at, revoked_at')
      .order('created_at', { ascending: false });
    if (error) throw new Error(error.message);

    return (data ?? []).map((row) => ({
      id: String(row.id),
      label: String(row.label),
      keyPrefix: String(row.key_prefix),
      createdAt: String(row.created_at),
      lastUsedAt: row.last_used_at === null ? null : String(row.last_used_at),
      revokedAt: row.revoked_at === null ? null : String(row.revoked_at),
    }));
  }

  /**
   * Revoke a key. Takes effect on the key's next use with nothing to
   * invalidate: the edge function resolves a revoked key to null every time.
   */
  async revoke(id: string): Promise<void> {
    const { error } = await this.deps.client
      .from('mcp_api_keys')
      .update({ revoked_at: this.deps.now().toISOString() })
      .eq('id', id);
    if (error) throw new Error(error.message);
  }
}
