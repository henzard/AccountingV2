-- ============================================================================
-- 0021_mcp_api_keys.sql
--
-- Device-issued API keys for the remote MCP server (supabase/functions/mcp).
--
-- WHY A KEY AND NOT A SESSION: an MCP client (Claude Code, claude.ai) speaks
-- HTTP and cannot run Supabase email/password auth, cannot hold a refresh
-- token rotation, and cannot re-prompt for a password. The phone — which IS
-- signed in — mints a random key, keeps the plaintext nowhere, and stores only
-- its SHA-256 hash here. The user pastes the plaintext into their MCP client
-- once. Revoking is a single UPDATE from the phone.
--
-- WHY THE HASH AND NOT THE KEY: this table is the one place an attacker with
-- read access to the database would look. Storing only the digest means a
-- database leak yields nothing usable against the API — the key itself exists
-- only in the user's MCP client config. SHA-256 (not bcrypt/argon2) is the
-- right primitive here precisely because the input is 256 bits of CSPRNG
-- output, not a human-chosen password: there is no dictionary to run and no
-- work factor worth paying on a per-request lookup path.
--
-- WHY sync_push NEEDS auth.uid(): public.sync_push resolves write permission
-- through private.is_household_member(), which reads auth.uid(). A
-- service-role caller has auth.uid() = NULL, so EVERY op in a service-role
-- push is rejected. public.mcp_sync_push (migration 0022) closes that gap: it
-- resolves the user and household from a key's digest and sets the claims
-- itself, so no JWT is minted and no signing secret is involved.
--
-- WHAT THIS MEANS FOR READS, stated here because it is easy to assume
-- otherwise: reads do NOT run under the user's RLS. The MCP function queries
-- with the service-role client and filters on the key's household_id by hand,
-- and re-checks household membership on every request (removal is not
-- revocation). Only the WRITE path is protected structurally, by sync_push.
--
-- COLUMN-LEVEL GRANTS: the phone must insert a key and revoke a key, and must
-- never be able to read back a key_hash (no offline lookup surface from a
-- stolen anon session) or rewrite one (which would silently re-point an
-- existing, already-distributed key at a different secret). REVOKE ALL first,
-- because Supabase's default privileges on `public` would otherwise hand
-- `authenticated` more than the grants below.
--
-- ACCOUNT DELETION: user_id carries ON DELETE CASCADE against auth.users, so
-- supabase/functions/delete-account (which deletes the auth user as its final
-- step) removes a user's keys with no extra code. That matters: a surviving
-- key would otherwise outlive the account it authenticates.
-- ============================================================================

CREATE TABLE public.mcp_api_keys (
    id text NOT NULL,
    user_id uuid NOT NULL,
    household_id text NOT NULL,
    -- User-facing name ("Claude Code on my laptop"), so a key can be told apart
    -- from the others in the revoke list.
    label text NOT NULL,
    -- Leading characters of the plaintext, stored so the phone can show which
    -- key is which after the plaintext is gone. Never enough to reconstruct it.
    key_prefix text NOT NULL,
    key_hash text NOT NULL,
    created_at timestamptz DEFAULT now() NOT NULL,
    last_used_at timestamptz,
    revoked_at timestamptz,
    CONSTRAINT mcp_api_keys_label_not_blank CHECK (length(btrim(label)) > 0),
    CONSTRAINT mcp_api_keys_key_prefix_len CHECK (length(key_prefix) BETWEEN 1 AND 24),
    -- Hex SHA-256. Pinning the shape stops a client from storing a plaintext
    -- key in this column by mistake, which would defeat the whole design.
    CONSTRAINT mcp_api_keys_key_hash_sha256 CHECK (key_hash ~ '^[0-9a-f]{64}$')
);

ALTER TABLE ONLY public.mcp_api_keys
    ADD CONSTRAINT mcp_api_keys_pkey PRIMARY KEY (id);

-- UNIQUE also gives the lookup index the edge function authenticates through.
ALTER TABLE ONLY public.mcp_api_keys
    ADD CONSTRAINT mcp_api_keys_key_hash_key UNIQUE (key_hash);

ALTER TABLE ONLY public.mcp_api_keys
    ADD CONSTRAINT mcp_api_keys_user_id_fkey FOREIGN KEY (user_id)
    REFERENCES auth.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.mcp_api_keys
    ADD CONSTRAINT mcp_api_keys_household_id_fkey FOREIGN KEY (household_id)
    REFERENCES public.households(id);

-- The phone's "keys for this account" list.
CREATE INDEX mcp_api_keys_user_id_idx ON public.mcp_api_keys (user_id);

ALTER TABLE public.mcp_api_keys ENABLE ROW LEVEL SECURITY;

-- Own keys only. Household membership is NOT part of the read predicate: a key
-- you issued stays visible to you (and revocable) even if you later leave the
-- household, which is exactly when you most want to revoke it.
CREATE POLICY mcp_api_keys_select ON public.mcp_api_keys
  FOR SELECT TO authenticated
  USING (user_id = (select auth.uid()));

-- Issuing a key is delegating your own access, so you must still be a member
-- of the household you are scoping it to.
CREATE POLICY mcp_api_keys_insert ON public.mcp_api_keys
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = (select auth.uid())
    AND private.is_household_member(household_id)
  );

-- Revoke (and rename). The grant below limits this to the revoked_at/label
-- columns; the policy limits it to your own rows.
CREATE POLICY mcp_api_keys_update ON public.mcp_api_keys
  FOR UPDATE TO authenticated
  USING (user_id = (select auth.uid()))
  WITH CHECK (user_id = (select auth.uid()));

REVOKE ALL ON public.mcp_api_keys FROM anon, authenticated;

GRANT SELECT (id, user_id, household_id, label, key_prefix, created_at, last_used_at, revoked_at)
  ON public.mcp_api_keys TO authenticated;
GRANT INSERT (id, user_id, household_id, label, key_prefix, key_hash)
  ON public.mcp_api_keys TO authenticated;
GRANT UPDATE (label, revoked_at) ON public.mcp_api_keys TO authenticated;

-- The edge function's key lookup and last_used_at bump.
GRANT ALL ON public.mcp_api_keys TO service_role;
