-- mcp_api_keys.test.sql
--
-- Contract for public.mcp_api_keys (migration 0020_mcp_api_keys.sql), the
-- store behind the remote MCP server's device-issued keys.
--
-- The properties that matter, and why:
--   * a key is yours alone — another user must not see, revoke or rename it;
--   * you cannot issue a key into a household you are not a member of, which
--     is the whole point of scoping the key (issuing one delegates YOUR
--     access, so it can never exceed it);
--   * `authenticated` cannot SELECT key_hash (a stolen session must not yield
--     an offline lookup table of digests) and cannot UPDATE it (which would
--     silently re-point an already-distributed key at a new secret);
--   * deleting the auth user takes the keys with it, so a key never outlives
--     the account it authenticates.
--
-- Seed pattern mirrors rls_cross_household.test.sql: insert as `postgres`
-- (RLS bypassed), then `set local role authenticated` + `set local
-- request.jwt.claims` per caller. Whole file is begin/rollback.

begin;
create extension if not exists pgtap with schema extensions;
select plan(16);

-- ---------------------------------------------------------------------------
-- Seed (as postgres, RLS bypassed).
--
--   hh-a -- user A (member). A issues keys here.
--   hh-b -- user B (member). A is NOT a member; B's key lives here.
-- ---------------------------------------------------------------------------
insert into auth.users (id, email)
values
  ('00000000-0000-0000-0000-00000000000a', 'a@test.local'),
  ('00000000-0000-0000-0000-00000000000b', 'b@test.local');

insert into public.households (id, name, payday_day, created_at, updated_at)
values
  ('hh-a', 'A Household', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
  ('hh-b', 'B Household', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');

insert into public.household_members (id, household_id, user_id, role, joined_at)
values
  ('hm-a', 'hh-a', '00000000-0000-0000-0000-00000000000a', 'owner', '2026-01-01T00:00:00.000Z'),
  ('hm-b', 'hh-b', '00000000-0000-0000-0000-00000000000b', 'owner', '2026-01-01T00:00:00.000Z');

-- B's pre-existing key, inserted as postgres so A's isolation can be checked
-- against a row A had no hand in creating.
insert into public.mcp_api_keys (id, user_id, household_id, label, key_prefix, key_hash)
values ('key-b', '00000000-0000-0000-0000-00000000000b', 'hh-b', 'B laptop', 'accv2_bbbb',
        repeat('b', 64));

-- ---------------------------------------------------------------------------
-- Structure.
-- ---------------------------------------------------------------------------
select ok(
  (select relrowsecurity from pg_class where oid = 'public.mcp_api_keys'::regclass),
  'RLS is enabled on mcp_api_keys');

select ok(
  NOT has_column_privilege('authenticated', 'public.mcp_api_keys', 'key_hash', 'select'),
  'authenticated cannot SELECT key_hash');

select ok(
  NOT has_column_privilege('authenticated', 'public.mcp_api_keys', 'key_hash', 'update'),
  'authenticated cannot UPDATE key_hash (no silent re-pointing of a live key)');

select ok(
  has_column_privilege('authenticated', 'public.mcp_api_keys', 'key_hash', 'insert'),
  'authenticated CAN INSERT key_hash (that is how a key is created)');

select ok(
  has_column_privilege('authenticated', 'public.mcp_api_keys', 'revoked_at', 'update'),
  'authenticated CAN UPDATE revoked_at (revocation)');

select ok(
  NOT has_table_privilege('anon', 'public.mcp_api_keys', 'select'),
  'anon has no access at all');

-- A plaintext key stored in key_hash by mistake must be rejected outright.
select throws_ok(
  $$insert into public.mcp_api_keys (id, user_id, household_id, label, key_prefix, key_hash)
    values ('key-bad', '00000000-0000-0000-0000-00000000000a', 'hh-a', 'bad', 'accv2_x',
            'accv2_not_a_sha256_digest')$$,
  '23514',
  NULL,
  'key_hash must be hex SHA-256');

-- ---------------------------------------------------------------------------
-- As user A.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claims to '{"sub":"00000000-0000-0000-0000-00000000000a","role":"authenticated"}';

select lives_ok(
  $$insert into public.mcp_api_keys (id, user_id, household_id, label, key_prefix, key_hash)
    values ('key-a', '00000000-0000-0000-0000-00000000000a', 'hh-a', 'A laptop', 'accv2_aaaa',
            repeat('a', 64))$$,
  'member can issue a key for their own household');

-- Issuing into a household A does not belong to would hand the MCP client
-- access A does not have.
select throws_ok(
  $$insert into public.mcp_api_keys (id, user_id, household_id, label, key_prefix, key_hash)
    values ('key-a2', '00000000-0000-0000-0000-00000000000a', 'hh-b', 'sneak', 'accv2_cccc',
            repeat('c', 64))$$,
  '42501',
  NULL,
  'cannot issue a key into a household you are not a member of');

-- Issuing a key AS someone else would let A hand out B's access.
select throws_ok(
  $$insert into public.mcp_api_keys (id, user_id, household_id, label, key_prefix, key_hash)
    values ('key-a3', '00000000-0000-0000-0000-00000000000b', 'hh-a', 'impersonate', 'accv2_dddd',
            repeat('d', 64))$$,
  '42501',
  NULL,
  'cannot issue a key under another user_id');

select is(
  (select count(*)::int from public.mcp_api_keys),
  1, 'A sees only their own key, not B''s');

select is(
  (select id from public.mcp_api_keys),
  'key-a', 'and the row A sees is their own');

-- Revoking is an UPDATE of revoked_at on your own row.
update public.mcp_api_keys set revoked_at = now() where id = 'key-a';
select is(
  (select count(*)::int from public.mcp_api_keys where id = 'key-a' and revoked_at is not null),
  1, 'A can revoke their own key');

-- B's row is invisible to A, so the UPDATE matches nothing rather than erroring.
update public.mcp_api_keys set revoked_at = now() where id = 'key-b';
reset role;
select is(
  (select count(*)::int from public.mcp_api_keys where id = 'key-b' and revoked_at is not null),
  0, 'A cannot revoke another user''s key');

-- ---------------------------------------------------------------------------
-- Account deletion (as postgres): the key must not outlive the auth user.
-- ---------------------------------------------------------------------------
select is(
  (select count(*)::int from public.mcp_api_keys where user_id = '00000000-0000-0000-0000-00000000000b'),
  1, 'B''s key exists before B is deleted');

delete from auth.users where id = '00000000-0000-0000-0000-00000000000b';

select is(
  (select count(*)::int from public.mcp_api_keys where user_id = '00000000-0000-0000-0000-00000000000b'),
  0, 'deleting the auth user cascades the key away');

select * from finish();
rollback;
