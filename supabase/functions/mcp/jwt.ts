/**
 * Crypto helpers for the MCP endpoint: API-key hashing and short-lived user
 * JWT minting. Web Crypto only — no third-party JWT library, because the whole
 * job is two HMACs and a base64url encode, and a dependency here would be one
 * more thing with read access to the signing secret.
 */

const encoder = new TextEncoder();

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Hex SHA-256 of an API key. The database stores only this (see migration
 * 0020), so a leak of the table yields nothing usable against the endpoint.
 *
 * SHA-256 rather than bcrypt/argon2 on purpose: the input is 256 bits of
 * CSPRNG output, not a human-chosen password, so there is no dictionary to
 * run and a work factor would only tax the per-request lookup.
 */
export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

export interface MintUserJwtOptions {
  /** auth.users.id the minted token should act as — becomes `sub`/auth.uid(). */
  userId: string;
  /** The project's JWT secret (HS256). Never logged, never returned. */
  secret: string;
  /** `iss` claim, e.g. https://<ref>.supabase.co/auth/v1. */
  issuer: string;
  /** Default 300s: long enough for one MCP call, short enough to be useless if it leaks. */
  ttlSeconds?: number;
  /** Injectable clock for tests. */
  nowSeconds?: number;
}

/**
 * Mint a Supabase-compatible user JWT.
 *
 * This is what makes the MCP server safe: rather than running as service_role
 * and re-implementing "which household may this key touch?", it acts AS the
 * user who issued the key, so every read goes through that user's RLS policies
 * and every write through public.sync_push's own
 * private.is_household_member(auth.uid()) check. A service-role caller has
 * auth.uid() = NULL, which sync_push rejects outright — so this is not an
 * optimisation, it is the only way the write path works at all.
 */
export async function mintUserJwt(options: MintUserJwtOptions): Promise<string> {
  const issuedAt = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const expiresAt = issuedAt + (options.ttlSeconds ?? 300);

  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = {
    sub: options.userId,
    // PostgREST switches to the `authenticated` role from this claim; without
    // it the request would run as `anon` and every policy would deny.
    role: 'authenticated',
    aud: 'authenticated',
    iss: options.issuer,
    iat: issuedAt,
    exp: expiresAt,
  };

  const signingInput = `${base64UrlEncode(encoder.encode(JSON.stringify(header)))}.${base64UrlEncode(
    encoder.encode(JSON.stringify(payload)),
  )}`;

  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(options.secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(signingInput));

  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}
