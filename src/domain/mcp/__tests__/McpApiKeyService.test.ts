/**
 * McpApiKeyService.test.ts
 *
 * The properties that matter are the security ones: the plaintext must never
 * be what is sent to the server, the digest must be what is, and the stored
 * prefix must not be enough to reconstruct the key. The rest of the suite
 * covers the shapes the UI depends on.
 */

import {
  McpApiKeyService,
  MCP_KEY_PREFIX,
  MCP_KEY_BYTES,
  type McpApiKeyClient,
} from '../McpApiKeyService';

interface Captured {
  inserts: Record<string, unknown>[];
  selects: string[];
  updates: { values: Record<string, unknown>; column: string; value: unknown }[];
}

function makeClient(
  captured: Captured,
  options: {
    rows?: Record<string, unknown>[];
    insertError?: string;
    selectError?: string;
    updateError?: string;
  } = {},
): McpApiKeyClient {
  return {
    from: (_table: string) => ({
      insert: async (row) => {
        captured.inserts.push(row);
        return { error: options.insertError ? { message: options.insertError } : null };
      },
      select: (columns: string) => {
        captured.selects.push(columns);
        return {
          order: async () => ({
            data: options.selectError ? null : (options.rows ?? []),
            error: options.selectError ? { message: options.selectError } : null,
          }),
        };
      },
      update: (values) => ({
        eq: async (column, value) => {
          captured.updates.push({ values, column, value });
          return { error: options.updateError ? { message: options.updateError } : null };
        },
      }),
    }),
  };
}

/** Deterministic stand-ins; the real ones come from expo-crypto. */
function makeService(
  captured: Captured,
  options: Parameters<typeof makeClient>[1] = {},
): McpApiKeyService {
  return new McpApiKeyService({
    client: makeClient(captured, options),
    randomBytes: async (n) => new Uint8Array(Array.from({ length: n }, (_, i) => i)),
    sha256Hex: async (input) =>
      // Not a real SHA — a stand-in that still proves the digest, and not the
      // plaintext, is what reaches the server.
      input.length.toString(16).padStart(64, 'f'),
    newId: () => 'key-id-1',
    now: () => new Date('2027-01-01T00:00:00.000Z'),
  });
}

const ISSUE_INPUT = { label: 'Laptop', householdId: 'hh-1', userId: 'user-1' };

describe('McpApiKeyService.issue', () => {
  it('never sends the plaintext to the server, only its digest', async () => {
    const captured: Captured = { inserts: [], selects: [], updates: [] };
    const { plaintext } = await makeService(captured).issue(ISSUE_INPUT);

    const row = captured.inserts[0];
    expect(captured.inserts).toHaveLength(1);
    expect(Object.values(row)).not.toContain(plaintext);
    expect(row.key_hash).toBe(plaintext.length.toString(16).padStart(64, 'f'));
    // Belt and braces: the secret must not appear anywhere in the payload.
    expect(JSON.stringify(row)).not.toContain(plaintext.slice(MCP_KEY_PREFIX.length));
  });

  it('generates a prefixed key with 32 bytes of entropy as hex', async () => {
    const captured: Captured = { inserts: [], selects: [], updates: [] };
    const { plaintext } = await makeService(captured).issue(ISSUE_INPUT);

    expect(plaintext.startsWith(MCP_KEY_PREFIX)).toBe(true);
    const body = plaintext.slice(MCP_KEY_PREFIX.length);
    expect(body).toHaveLength(MCP_KEY_BYTES * 2);
    expect(body).toMatch(/^[0-9a-f]+$/);
  });

  it('stores a prefix sample too short to reconstruct the key', async () => {
    const captured: Captured = { inserts: [], selects: [], updates: [] };
    const { plaintext } = await makeService(captured).issue(ISSUE_INPUT);

    const prefix = String(captured.inserts[0].key_prefix);
    expect(plaintext.startsWith(prefix)).toBe(true);
    expect(prefix.length).toBeLessThan(plaintext.length);
    // Within the 24-char CHECK on key_prefix in migration 0021.
    expect(prefix.length).toBeLessThanOrEqual(24);
  });

  it('scopes the key to the given user and household', async () => {
    const captured: Captured = { inserts: [], selects: [], updates: [] };
    await makeService(captured).issue(ISSUE_INPUT);

    expect(captured.inserts[0].user_id).toBe('user-1');
    expect(captured.inserts[0].household_id).toBe('hh-1');
  });

  it('trims the label and rejects a blank one before touching the server', async () => {
    const captured: Captured = { inserts: [], selects: [], updates: [] };
    const service = makeService(captured);

    await service.issue({ ...ISSUE_INPUT, label: '  Laptop  ' });
    expect(captured.inserts[0].label).toBe('Laptop');

    await expect(service.issue({ ...ISSUE_INPUT, label: '   ' })).rejects.toThrow(/name/i);
    expect(captured.inserts).toHaveLength(1);
  });

  it('surfaces the server error rather than returning a dead key', async () => {
    const captured: Captured = { inserts: [], selects: [], updates: [] };
    await expect(
      makeService(captured, { insertError: 'duplicate key value' }).issue(ISSUE_INPUT),
    ).rejects.toThrow('duplicate key value');
  });

  it('refuses a digest that is not hex SHA-256', async () => {
    const captured: Captured = { inserts: [], selects: [], updates: [] };
    const service = new McpApiKeyService({
      client: makeClient(captured),
      randomBytes: async (n) => new Uint8Array(n),
      sha256Hex: async () => 'not-a-digest',
      newId: () => 'key-id-1',
      now: () => new Date(),
    });

    await expect(service.issue(ISSUE_INPUT)).rejects.toThrow(/hash/i);
    expect(captured.inserts).toHaveLength(0);
  });
});

describe('McpApiKeyService.list', () => {
  it('never asks for key_hash, which authenticated cannot read', async () => {
    const captured: Captured = { inserts: [], selects: [], updates: [] };
    await makeService(captured).list();
    expect(captured.selects[0]).not.toContain('key_hash');
  });

  it('maps rows, keeping nullable timestamps null rather than "null"', async () => {
    const captured: Captured = { inserts: [], selects: [], updates: [] };
    const rows = [
      {
        id: 'k1',
        label: 'Laptop',
        key_prefix: 'accv2_mcp_0001',
        created_at: '2027-01-01T00:00:00Z',
        last_used_at: null,
        revoked_at: null,
      },
    ];

    const [key] = await makeService(captured, { rows }).list();
    expect(key).toEqual({
      id: 'k1',
      label: 'Laptop',
      keyPrefix: 'accv2_mcp_0001',
      createdAt: '2027-01-01T00:00:00Z',
      lastUsedAt: null,
      revokedAt: null,
    });
  });

  it('returns an empty list when the table has no rows', async () => {
    const captured: Captured = { inserts: [], selects: [], updates: [] };
    expect(await makeService(captured).list()).toEqual([]);
  });

  it('surfaces a read error', async () => {
    const captured: Captured = { inserts: [], selects: [], updates: [] };
    await expect(makeService(captured, { selectError: 'boom' }).list()).rejects.toThrow('boom');
  });
});

describe('McpApiKeyService.revoke', () => {
  it('stamps revoked_at on that key only, and changes nothing else', async () => {
    const captured: Captured = { inserts: [], selects: [], updates: [] };
    await makeService(captured).revoke('k1');

    expect(captured.updates).toHaveLength(1);
    expect(captured.updates[0].column).toBe('id');
    expect(captured.updates[0].value).toBe('k1');
    expect(Object.keys(captured.updates[0].values)).toEqual(['revoked_at']);
  });

  it('surfaces a revoke failure instead of reporting success', async () => {
    const captured: Captured = { inserts: [], selects: [], updates: [] };
    await expect(makeService(captured, { updateError: 'nope' }).revoke('k1')).rejects.toThrow(
      'nope',
    );
  });
});
