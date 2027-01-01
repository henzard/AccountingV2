import { assertEquals, assert, assertNotEquals } from 'jsr:@std/assert';
import { base64UrlEncode, mintUserJwt, sha256Hex } from '../jwt.ts';

const encoder = new TextEncoder();

function decodeSegment(segment: string): Record<string, unknown> {
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(atob(padded + '='.repeat((4 - (padded.length % 4)) % 4)));
}

async function verify(token: string, secret: string): Promise<boolean> {
  const [header, payload, signature] = token.split('.');
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const raw = signature.replace(/-/g, '+').replace(/_/g, '/');
  const bytes = Uint8Array.from(atob(raw + '='.repeat((4 - (raw.length % 4)) % 4)), (c) =>
    c.charCodeAt(0),
  );
  return crypto.subtle.verify('HMAC', key, bytes, encoder.encode(`${header}.${payload}`));
}

// Known vectors, so a change to the hashing would be caught here rather than
// by every stored key silently failing to match.
Deno.test('sha256Hex matches the published SHA-256 vectors', async () => {
  assertEquals(
    await sha256Hex(''),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
  assertEquals(
    await sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
});

Deno.test('base64UrlEncode is URL-safe and unpadded', () => {
  const encoded = base64UrlEncode(new Uint8Array([251, 255, 190, 239]));
  assert(!encoded.includes('+'));
  assert(!encoded.includes('/'));
  assert(!encoded.includes('='));
});

Deno.test('mintUserJwt produces a token Supabase will accept as the user', async () => {
  const token = await mintUserJwt({
    userId: 'user-1',
    secret: 'super-secret',
    issuer: 'https://example.supabase.co/auth/v1',
    nowSeconds: 1_700_000_000,
  });

  const [headerSegment, payloadSegment] = token.split('.');
  assertEquals(decodeSegment(headerSegment), { alg: 'HS256', typ: 'JWT' });

  const payload = decodeSegment(payloadSegment);
  // `sub` is what becomes auth.uid(), and `role` is what makes PostgREST apply
  // the `authenticated` policies instead of `anon`.
  assertEquals(payload.sub, 'user-1');
  assertEquals(payload.role, 'authenticated');
  assertEquals(payload.aud, 'authenticated');
  assertEquals(payload.iss, 'https://example.supabase.co/auth/v1');
  assertEquals(payload.iat, 1_700_000_000);
  assertEquals(payload.exp, 1_700_000_300, 'default TTL is 5 minutes');

  assert(await verify(token, 'super-secret'), 'signature verifies with the signing secret');
});

Deno.test('mintUserJwt signature does not verify under a different secret', async () => {
  const token = await mintUserJwt({
    userId: 'user-1',
    secret: 'super-secret',
    issuer: 'https://example.supabase.co/auth/v1',
  });
  assertEquals(await verify(token, 'wrong-secret'), false);
});

Deno.test('mintUserJwt honours an explicit TTL', async () => {
  const token = await mintUserJwt({
    userId: 'user-1',
    secret: 's',
    issuer: 'i',
    ttlSeconds: 60,
    nowSeconds: 1_000,
  });
  assertEquals(decodeSegment(token.split('.')[1]).exp, 1_060);
});

Deno.test('tokens for different users differ', async () => {
  const a = await mintUserJwt({ userId: 'a', secret: 's', issuer: 'i', nowSeconds: 1 });
  const b = await mintUserJwt({ userId: 'b', secret: 's', issuer: 'i', nowSeconds: 1 });
  assertNotEquals(a, b);
});
