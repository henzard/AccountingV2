/**
 * Crypto helpers for the MCP endpoint: API-key hashing. Web Crypto only.
 *
 * This file used to mint short-lived user JWTs so that public.sync_push would
 * see a real auth.uid(). That is gone: public.mcp_sync_push now resolves the
 * user from the key digest and sets the claims itself, so no signing secret is
 * in the path and nothing breaks when the project rotates to asymmetric JWT
 * signing keys.
 */

const encoder = new TextEncoder();

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Hex SHA-256 of an API key. The database stores only this (see migration
 * 0021), so a leak of the table yields nothing usable against the endpoint.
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
