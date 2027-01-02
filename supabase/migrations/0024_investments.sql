-- ============================================================================
-- 0024_investments.sql
--
-- Investment tracking: what the household OWNS, alongside what it spends
-- (envelopes) and what it owes (debts). Covers the asset classes this
-- household actually holds -- TFSA, unit trusts and ETFs, shares including
-- offshore, crypto, and property.
--
-- ── Two tables, because value is DERIVED, not stored ───────────────────────
-- `investment_accounts` is identity only: what the account IS (name, type,
-- institution). `investment_valuations` is the value series: what it was
-- WORTH on a given date, and how much had been put in by then.
--
-- A single `current_value_cents` column on the account would have been
-- smaller, and is the mistake 0008 was written to undo. Storing a balance
-- that should be derived is exactly how `envelopes.allocated_cents` came to
-- be read as "saved", which completed Baby Step 1 the moment someone typed a
-- number into an allocation field. So the current value of an account is the
-- newest valuation row, derived the same way period spend and fund balances
-- already are:
--
--   current_value_cents = (latest valuation by as_of_date).value_cents
--   growth_cents        = value_cents - contributed_cents
--
-- It also keeps the history. Investment tracking without a series cannot
-- answer "is this growing?", which is the only question worth asking of an
-- investment, and an overwritten value cannot be recovered afterwards.
--
-- `contributed_cents` is cumulative-as-at-that-date, because that is the
-- shape a statement arrives in: a statement states the balance and the total
-- contributed to date, not the delta since the last one. Storing the delta
-- would force the app to reconstruct the running total, and a single missed
-- statement would then understate contributions forever.
--
-- ── DEPLOY ORDER (the thing that bites) ────────────────────────────────────
-- This migration MUST be applied before a client carrying the matching local
-- migration 0018 ships. Until it is, every investment op is rejected by
-- `private.apply_one_op` with `unsupported` -- the tables are not in its
-- allowlist -- so investments would stay device-local and never replicate.
--
-- There is a SECOND allowlist, which is easy to miss: `public.sync_row_state`
-- keeps its own `c_tables` and raises `unsupported table` without it. Both
-- are extended below.
--
-- The two function redefinitions are FORWARD migrations (CREATE OR REPLACE),
-- matching 0002/0004/0005/0008's pattern: each body is the CURRENT definition
-- of that function, byte-for-byte, with ONLY the `c_tables` allowlist
-- extended. Verified mechanically when this file was generated -- exactly one
-- line differs in each.
--   * private.apply_one_op  -- last fully defined in 0018
--   * public.sync_row_state -- last fully defined in 0008
-- `public.sync_push` needs no change: it has no table allowlist of its own
-- and delegates every op to `private.apply_one_op`.
--
-- Writes reach these tables ONLY through sync_push, so `authenticated` gets
-- SELECT and nothing else, exactly as for every other synced table.
--
-- Idempotent: CREATE TABLE IF NOT EXISTS + DROP POLICY IF EXISTS before
-- CREATE POLICY + pure CREATE OR REPLACE FUNCTION; safe to re-run and safe on
-- a fresh `supabase db reset`.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.investment_accounts (
    id text NOT NULL,
    household_id text NOT NULL,
    name text NOT NULL,
    -- tfsa | unit_trust | shares | crypto | property | retirement | other.
    -- Deliberately not a CHECK constraint or an enum: a newer client inventing
    -- a type must not have its ops rejected by an older server, which
    -- `apply_one_op` would surface as a hard sync failure rather than a
    -- degraded row. The app validates the type it writes.
    account_type text NOT NULL,
    institution text,
    is_archived boolean DEFAULT false NOT NULL,
    sort_order integer DEFAULT 0 NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    deleted_at timestamptz
);

ALTER TABLE public.investment_accounts
    DROP CONSTRAINT IF EXISTS investment_accounts_pkey;
ALTER TABLE ONLY public.investment_accounts
    ADD CONSTRAINT investment_accounts_pkey PRIMARY KEY (id);

CREATE TABLE IF NOT EXISTS public.investment_valuations (
    id text NOT NULL,
    household_id text NOT NULL,
    investment_account_id text NOT NULL,
    value_cents bigint NOT NULL,
    contributed_cents bigint DEFAULT 0 NOT NULL,
    as_of_date text NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    deleted_at timestamptz
);

ALTER TABLE public.investment_valuations
    DROP CONSTRAINT IF EXISTS investment_valuations_pkey;
ALTER TABLE ONLY public.investment_valuations
    ADD CONSTRAINT investment_valuations_pkey PRIMARY KEY (id);

-- No FOREIGN KEY to investment_accounts on purpose. Ops arrive in whatever
-- order the oplog replays them, and two offline devices can push an account
-- and its first valuation in either order; a foreign key would make the
-- valuation op fail outright instead of landing and becoming meaningful once
-- its account arrives. `transactions.envelope_id` is unconstrained here for
-- the same reason.

CREATE INDEX IF NOT EXISTS investment_accounts_household_idx
    ON public.investment_accounts (household_id);
CREATE INDEX IF NOT EXISTS investment_valuations_household_account_idx
    ON public.investment_valuations (household_id, investment_account_id);

ALTER TABLE public.investment_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.investment_valuations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS investment_accounts_select ON public.investment_accounts;
CREATE POLICY investment_accounts_select ON public.investment_accounts
  FOR SELECT TO authenticated
  USING (private.is_household_member(household_id));

DROP POLICY IF EXISTS investment_valuations_select ON public.investment_valuations;
CREATE POLICY investment_valuations_select ON public.investment_valuations
  FOR SELECT TO authenticated
  USING (private.is_household_member(household_id));

-- REVOKE FIRST, and not as a formality. This project's database carries
-- Supabase's default `GRANT ALL ON TABLES TO anon, authenticated`, so a new
-- table arrives with INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES and TRIGGER
-- already granted to every signed-in user -- the `GRANT SELECT` below would
-- ADD nothing and restrict nothing.
--
-- RLS is what actually holds the line for INSERT/UPDATE/DELETE: with only a
-- SELECT policy, an INSERT is refused outright (42501) and a DELETE matches no
-- rows. TRUNCATE is the exception -- it is not row-level, so no policy
-- constrains it. It is not reachable through PostgREST, which exposes no
-- TRUNCATE verb, so this is a least-privilege gap rather than something an app
-- user can exploit; but it means the whole protection of these tables rests on
-- one SELECT-only policy being present and correct, with nothing behind it.
--
-- These two tables therefore get the narrow grant the other synced tables
-- should have. The pre-existing 18 are deliberately NOT changed here: that is
-- a security change across the entire schema, it needs each table's real write
-- path checked first (`user_consent`, `user_fcm_tokens` and `user_preferences`
-- are written by the client directly, NOT through sync_push, so a blanket
-- revoke would break them), and it does not belong inside a feature migration.
REVOKE ALL ON public.investment_accounts FROM anon, authenticated;
REVOKE ALL ON public.investment_valuations FROM anon, authenticated;

-- Reads only. Every write arrives through sync_push, which is SECURITY DEFINER
-- and runs as the owner, so the client never needs a write privilege here.
GRANT SELECT ON public.investment_accounts TO authenticated, anon;
GRANT SELECT ON public.investment_valuations TO authenticated, anon;
GRANT ALL ON public.investment_accounts TO service_role;
GRANT ALL ON public.investment_valuations TO service_role;

-- ---------------------------------------------------------------------------
-- Allowlist 1 of 2: private.apply_one_op (last fully defined in 0018).
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.apply_one_op(p_op jsonb)
    RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = ''
    AS $fn$
DECLARE
  c_tables   constant text[] := array['households', 'household_members', 'envelopes', 'envelope_contributions', 'transactions', 'debts', 'meter_readings', 'baby_steps', 'slip_queue', 'investment_accounts', 'investment_valuations'];
  v_op_id    text  := p_op->>'op_id';
  v_hh       text  := p_op->>'household_id';
  v_table    text  := p_op->>'table';
  v_row_id   text  := p_op->>'row_id';
  v_op_type  text  := p_op->>'op_type';
  v_payload  jsonb := coalesce(p_op->'payload', '{}'::jsonb);
  v_allowed  text[];
  v_inserted boolean;
  -- SEC2-5: rows the generic insert actually wrote. 0 means the
  -- `ON CONFLICT (id) DO NOTHING` suppressed it, i.e. that id is taken.
  v_ins_rows int;
  -- SEC2-5: the `col IS DISTINCT FROM 'literal'` predicate built from the
  -- payload, and the answer it evaluates to against the existing row.
  v_cmp      text;
  v_differs  boolean;
  v_actual   text;
  v_cols     text;
  v_vals     text;
  v_set      text;
  v_field    text;
  v_delta    text;
  v_clamp    text;
  -- 0018: the debts balance-decrement expression, built ONCE so the same
  -- text is used for the new balance AND for the amount credited to
  -- total_paid_cents (old balance minus new balance). See the increment
  -- apply branch below.
  v_bal_expr text;
  v_caller   text;
  v_target_uid  text;
  v_target_role text;
  v_membership_count int;
  v_role     text;
  v_actor_uid uuid := (select auth.uid());
BEGIN
  -- Validation (pre-oplog): v must be 1, table allowlisted, op_type known.
  -- Rejected here => no oplog row is ever written.
  IF (p_op->>'v') IS DISTINCT FROM '1'
     OR NOT (v_table = ANY (c_tables))
     OR v_op_type IS NULL
     OR NOT (v_op_type = ANY (array['insert', 'update', 'delete', 'increment'])) THEN
    RETURN jsonb_build_object('op_id', v_op_id, 'status', 'rejected', 'code', 'unsupported');
  END IF;

  -- --------------------------------------------------------------------
  -- SEC2-11: device_id identifies the WRITER, not a table column, but a
  -- client-authenticated call (v_actor_uid IS NOT NULL, i.e. this op
  -- reached apply_one_op via sync_push) claiming a `server:`-prefixed
  -- device_id is impersonating one of this function's own privileged
  -- callers: join_household_via_invite, delete_my_account_data,
  -- remove_household_member, and apply_server_op (used by extract-slip and
  -- this migration's cleanup-slip-images function) all stamp device_id =
  -- 'server:...' -- and all of THEM reach the database with NO
  -- authenticated JWT `sub` (v_actor_uid IS NULL), since they call either
  -- as SECURITY DEFINER acting on the caller's own authority (the first
  -- three) or with the service_role key (apply_server_op). So a
  -- non-NULL v_actor_uid together with a `server:` device_id can only ever
  -- mean a client is lying about who wrote the op. Rejected with
  -- `forbidden_column`: src/data/sync/SyncEngine.ts's
  -- PERMANENT_REJECT_CODES already treats that code as
  -- deterministic-and-final (re-pushing the SAME op re-evaluates the SAME
  -- committed state and is refused identically), so this dead-letters on
  -- the first rejection rather than falling through to the "unexpected
  -- code" retry-with-backoff path a brand-new code would hit.
  -- --------------------------------------------------------------------
  IF v_actor_uid IS NOT NULL AND (p_op->>'device_id') LIKE 'server:%' THEN
    RETURN jsonb_build_object('op_id', v_op_id, 'status', 'rejected', 'code', 'forbidden_column');
  END IF;

  -- Per-table payload column allowlist: every real column minus the
  -- wire/server-owned id + household_id.
  SELECT array_agg(a.attname)
    INTO v_allowed
  FROM pg_catalog.pg_attribute a
  WHERE a.attrelid = ('public.' || quote_ident(v_table))::regclass
    AND a.attnum > 0
    AND NOT a.attisdropped
    AND a.attname NOT IN ('id', 'household_id');

  -- --------------------------------------------------------------------
  -- 0009 (DB-2), gated by 0010 DB-6(b): slip_queue system-owned columns.
  -- Strip openai_cost_cents from the payload entirely (the client's value,
  -- if any, is simply ignored -- never applied), and force created_by to
  -- the authenticated caller on insert (ignoring whatever the payload
  -- claims), so a CLIENT push via sync_push can never attribute a slip to
  -- someone else or write its own OpenAI cost. Done BEFORE the
  -- forbidden_column allowlist check below so a legitimate combined
  -- payload (e.g. ExtractSlipUseCase's completed-transition, which
  -- includes openai_cost_cents alongside status/merchant/etc.) is never
  -- rejected wholesale -- only the protected keys' values are
  -- discarded/overridden.
  --
  -- 0010 DB-6(b) addition: gated on `v_actor_uid IS NOT NULL` -- i.e. an
  -- authenticated CLIENT call via sync_push (which always carries a JWT
  -- `sub`), never the privileged server path. extract-slip now writes
  -- slip_queue (including the real openai_cost_cents it just computed)
  -- through `apply_server_op`, which calls this SAME function with the
  -- service_role key and consequently NO `sub` claim (v_actor_uid IS
  -- NULL). Without this gate, the server's own authoritative cost write
  -- would be silently stripped to nothing -- the exact regression this
  -- gate prevents. apply_server_op is service_role-only (0001 grants), so
  -- a client can never reach this function with v_actor_uid NULL.
  -- --------------------------------------------------------------------
  IF v_table = 'slip_queue' AND v_actor_uid IS NOT NULL THEN
    v_payload := v_payload - 'openai_cost_cents';
    IF v_op_type = 'insert' THEN
      v_payload := v_payload || jsonb_build_object('created_by', to_jsonb(v_actor_uid::text));
    ELSE
      v_payload := v_payload - 'created_by';
    END IF;
  END IF;

  -- --------------------------------------------------------------------
  -- 0002 IMPORTANT-1 (security), extended by 0007 DB-1/DB-9: per-op
  -- authorization for household_members writes, enforced REGARDLESS of the
  -- household-level authorization in sync_push. sync_push authorizes a whole
  -- household for the caller (incl. the owner self-bootstrap path); that
  -- gate must NOT be read as "the caller may write ANY membership row for
  -- that household", nor as "the caller may insert a NEW row for themselves
  -- with any role just because they are already an authorized member of
  -- this household". Adding OTHER members and changing roles is the sole
  -- job of join_household_via_invite / owner RPCs (SECURITY DEFINER), which
  -- bypass sync_push entirely. So sync_push is not a path to write another
  -- user's membership, nor to acquire a second/elevated row for yourself:
  -- through it a caller may only touch their OWN household_members row, and
  -- only to
  --   (a) INSERT a brand-new bootstrap row (payload.user_id = caller, AND
  --       the caller has NO existing row -- active or soft-deleted -- for
  --       this household already, AND role='owner' is permitted only when
  --       the household has ZERO membership rows at all; every other insert
  --       must be role='member'), or
  --   (b) DELETE it -- soft-delete -- to leave the household (target row's
  --       user_id = caller), UNLESS the caller is the household's last
  --       ACTIVE owner.
  -- Everything else is rejected here, per-op (see 0007 for the full
  -- enumeration of rejected cases). This guard is UNCONDITIONAL on
  -- v_caller (auth.uid()) being non-null, which is exactly what keeps
  -- household_members closed to apply_server_op/service-role callers (see
  -- the header comment above) -- untouched by this migration.
  IF v_table = 'household_members' THEN
    v_caller := (select auth.uid())::text;
    IF v_op_type = 'insert' THEN
      IF v_caller IS NULL OR (v_payload->>'user_id') IS DISTINCT FROM v_caller THEN
        RETURN jsonb_build_object('op_id', v_op_id, 'status', 'rejected', 'code', 'forbidden_member');
      END IF;

      IF EXISTS (
        SELECT 1 FROM public.household_members
        WHERE household_id = v_hh AND user_id = v_caller
      ) THEN
        RETURN jsonb_build_object('op_id', v_op_id, 'status', 'rejected', 'code', 'forbidden_member');
      END IF;

      SELECT count(*) INTO v_membership_count
      FROM public.household_members
      WHERE household_id = v_hh;

      v_role := v_payload->>'role';
      IF v_membership_count = 0 THEN
        IF v_role IS DISTINCT FROM 'owner' THEN
          RETURN jsonb_build_object('op_id', v_op_id, 'status', 'rejected', 'code', 'forbidden_member');
        END IF;
      ELSE
        IF v_role IS DISTINCT FROM 'member' THEN
          RETURN jsonb_build_object('op_id', v_op_id, 'status', 'rejected', 'code', 'forbidden_member');
        END IF;
      END IF;
    ELSIF v_op_type = 'delete' THEN
      EXECUTE format('SELECT user_id, role FROM public.household_members WHERE id = %L', v_row_id)
        INTO v_target_uid, v_target_role;
      IF v_caller IS NULL OR v_target_uid IS DISTINCT FROM v_caller THEN
        RETURN jsonb_build_object('op_id', v_op_id, 'status', 'rejected', 'code', 'forbidden_member');
      END IF;

      IF v_target_role = 'owner' AND NOT EXISTS (
        SELECT 1 FROM public.household_members
        WHERE household_id = v_hh
          AND role = 'owner'
          AND deleted_at IS NULL
          AND id <> v_row_id
      ) THEN
        RETURN jsonb_build_object('op_id', v_op_id, 'status', 'rejected', 'code', 'last_owner');
      END IF;
    ELSE
      -- update / increment on a membership row is never allowed via sync_push.
      RETURN jsonb_build_object('op_id', v_op_id, 'status', 'rejected', 'code', 'forbidden_member');
    END IF;
  END IF;

  BEGIN  -- per-op savepoint
    -- Record first so a duplicate op_id short-circuits to 'applied'
    -- (duplicate-ack, spec §6.11) before any apply work happens.
    INSERT INTO public.oplog (op_id, household_id, table_name, row_id, op_type, payload, actor_user_id, device_id, client_created_at)
    VALUES (v_op_id::uuid, v_hh, v_table, v_row_id, v_op_type, v_payload,
            v_actor_uid, p_op->>'device_id', (p_op->>'client_created_at')::timestamptz)
    ON CONFLICT (op_id) DO NOTHING
    RETURNING true INTO v_inserted;

    IF v_inserted IS NULL THEN
      RETURN jsonb_build_object('op_id', v_op_id, 'status', 'applied', 'code', 'duplicate');
    END IF;

    IF v_op_type = 'increment' THEN
      -- increment payload is {field, delta, clamp}; the target field is
      -- validated like a settable column.
      v_field := v_payload->>'field';
      v_delta := v_payload->>'delta';
      v_clamp := coalesce(v_payload->>'clamp', 'none');
      IF v_field IS NULL OR NOT (v_field = ANY (v_allowed)) THEN
        DELETE FROM public.oplog WHERE op_id = v_op_id::uuid;
        RETURN jsonb_build_object('op_id', v_op_id, 'status', 'rejected', 'code', 'forbidden_column');
      END IF;
    ELSE
      -- insert/update/delete payloads are column maps; any key outside the
      -- allowlist (id/household_id or an unknown column) is forbidden.
      IF EXISTS (SELECT 1 FROM jsonb_object_keys(v_payload) k WHERE NOT (k = ANY (v_allowed))) THEN
        DELETE FROM public.oplog WHERE op_id = v_op_id::uuid;
        RETURN jsonb_build_object('op_id', v_op_id, 'status', 'rejected', 'code', 'forbidden_column');
      END IF;
    END IF;

    -- update/delete/increment must target a row whose ACTUAL household_id
    -- equals the op's household_id.
    IF v_op_type IN ('update', 'delete', 'increment') THEN
      IF v_table = 'households' THEN
        EXECUTE format('SELECT id FROM public.households WHERE id = %L', v_row_id)
          INTO v_actual;
      ELSE
        EXECUTE format('SELECT household_id FROM public.%I WHERE id = %L', v_table, v_row_id)
          INTO v_actual;
      END IF;
      IF v_actual IS NULL THEN
        DELETE FROM public.oplog WHERE op_id = v_op_id::uuid;
        RETURN jsonb_build_object('op_id', v_op_id, 'status', 'rejected', 'code', 'row_missing');
      ELSIF v_actual IS DISTINCT FROM v_hh THEN
        DELETE FROM public.oplog WHERE op_id = v_op_id::uuid;
        RETURN jsonb_build_object('op_id', v_op_id, 'status', 'rejected', 'code', 'wrong_household');
      END IF;
    END IF;

    -- Apply.
    IF v_op_type = 'insert' THEN
      SELECT string_agg(format('%I', e.key), ', '), string_agg(format('%L', e.value), ', ')
        INTO v_cols, v_vals
      FROM jsonb_each_text(v_payload) e;
      IF v_table = 'households' THEN
        -- households IS its own scope (row_id = household id); there is NO
        -- household_id column to inject. Insert id + payload columns only.
        EXECUTE format(
          'INSERT INTO public.households (id%s) VALUES (%L%s) ON CONFLICT (id) DO NOTHING',
          CASE WHEN v_cols IS NULL THEN '' ELSE ', ' || v_cols END,
          v_row_id,
          CASE WHEN v_vals IS NULL THEN '' ELSE ', ' || v_vals END);
      ELSE
        -- SEC2-5: the `ON CONFLICT (id) DO NOTHING` is KEPT -- the row that is
        -- already there is the authoritative one and must not be overwritten
        -- by a late arrival -- but it is no longer reported as `applied`; see
        -- the ROW_COUNT check below.
        EXECUTE format(
          'INSERT INTO public.%I (id, household_id%s) VALUES (%L, %L%s) ON CONFLICT (id) DO NOTHING',
          v_table,
          CASE WHEN v_cols IS NULL THEN '' ELSE ', ' || v_cols END,
          v_row_id, v_hh,
          CASE WHEN v_vals IS NULL THEN '' ELSE ', ' || v_vals END);
      END IF;

      -- ----------------------------------------------------------------
      -- SEC2-5: did the insert actually write a row? ROW_COUNT is set by
      -- the EXECUTE above (either branch); 0 means the id was already
      -- taken and `DO NOTHING` swallowed the statement.
      --
      -- Reporting that as `applied` is what strands two devices on two
      -- different VALUES for the SAME deterministic id forever (see
      -- 0016's header). But a suppressed insert is NOT automatically a
      -- divergence: the overwhelmingly common case is two phones rolling
      -- the same period over and writing the SAME rows with the SAME
      -- numbers. Rejecting those would be a regression on every client
      -- already in the field -- 1.1.130/1.1.134 do not know `row_exists`,
      -- so it falls through their "unexpected code" branch: retried to the
      -- cap, stalling that household's whole push queue on every round in
      -- between, then dead-lettered and shown to the user as "couldn't be
      -- saved to the cloud". For a benign duplicate.
      --
      -- So the value is checked, and only a REAL difference is rejected:
      --
      --   * the comparison runs over the PAYLOAD's own keys, against the
      --     row already in the table, using `col IS DISTINCT FROM
      --     'literal'` -- the SAME unknown-literal-to-column-type coercion
      --     the INSERT above performs via `format('%L', e.value)`. That is
      --     what keeps representation differences from reading as real
      --     ones: a timestamptz compares as a timestamptz whatever text
      --     form it arrived in, `'50000'` compares as the integer 50000,
      --     and a boolean sent as JSON `true` or as SQLite's `1` both
      --     coerce to the same boolean (both are valid boolean literals --
      --     and whichever form arrived is the form the INSERT would have
      --     written, so the two paths cannot disagree). A JSON `null`
      --     renders as the NULL keyword, and `IS DISTINCT FROM NULL` is
      --     the null-safe test, never a null result.
      --   * `v_payload` at this point has ALREADY been through the column
      --     allowlist (unknown keys were rejected `forbidden_column`) and
      --     the slip_queue ownership pinning (openai_cost_cents stripped,
      --     created_by forced), so every key is a real column holding the
      --     value that WOULD have been inserted.
      --   * `created_at` / `updated_at` are excluded. They are pure
      --     bookkeeping stamped from each device's own clock, so two
      --     devices ALWAYS differ there; comparing them would reject every
      --     benign duplicate, which is the whole thing this check exists
      --     to avoid.
      --
      -- Identical (or payload-empty) => fall through to the unchanged
      -- `applied` return at the bottom, oplog row and all: byte-for-byte
      -- today's behaviour, so nothing changes for anyone.
      --
      -- The existing row must belong to THIS household -- `row_id` is the
      -- op's own row id, and sync_push has already authorized `v_hh` for
      -- this caller. If it does not, this is the same cross-household
      -- reach the update/delete path above has always refused, so it gets
      -- that path's `wrong_household` answer, not the new code (and no
      -- value comparison, which would read another household's row).
      --
      -- Every rejection deletes the oplog row appended at the top of this
      -- savepoint first, exactly as the other rejection branches do -- a
      -- rejected op must never reach the household's pull stream.
      -- ----------------------------------------------------------------
      GET DIAGNOSTICS v_ins_rows = ROW_COUNT;
      IF v_ins_rows = 0 THEN
        IF v_table = 'households' THEN
          EXECUTE format('SELECT id FROM public.households WHERE id = %L', v_row_id)
            INTO v_actual;
        ELSE
          EXECUTE format('SELECT household_id FROM public.%I WHERE id = %L', v_table, v_row_id)
            INTO v_actual;
        END IF;
        IF v_actual IS DISTINCT FROM v_hh THEN
          DELETE FROM public.oplog WHERE op_id = v_op_id::uuid;
          RETURN jsonb_build_object('op_id', v_op_id, 'status', 'rejected', 'code', 'wrong_household');
        END IF;

        SELECT string_agg(format('%I IS DISTINCT FROM %L', e.key, e.value), ' OR ')
          INTO v_cmp
        FROM jsonb_each_text(v_payload) e
        WHERE e.key NOT IN ('created_at', 'updated_at');

        IF v_cmp IS NULL THEN
          -- Nothing left to compare (empty payload, or bookkeeping only):
          -- the row is already there and nothing contradicts it.
          v_differs := false;
        ELSE
          EXECUTE format('SELECT (%s) FROM public.%I WHERE id = %L', v_cmp, v_table, v_row_id)
            INTO v_differs;
        END IF;

        IF coalesce(v_differs, false) THEN
          DELETE FROM public.oplog WHERE op_id = v_op_id::uuid;
          RETURN jsonb_build_object('op_id', v_op_id, 'status', 'rejected', 'code', 'row_exists');
        END IF;
        -- Benign duplicate -- fall through to the `applied` return below.
      END IF;
    ELSIF v_op_type = 'update' THEN
      SELECT string_agg(format('%I = %L', e.key, e.value), ', ')
        INTO v_set
      FROM jsonb_each_text(v_payload) e;
      IF v_set IS NOT NULL THEN
        EXECUTE format('UPDATE public.%I SET %s WHERE id = %L', v_table, v_set, v_row_id);
      END IF;
    ELSIF v_op_type = 'delete' THEN
      EXECUTE format('UPDATE public.%I SET deleted_at = now() WHERE id = %L', v_table, v_row_id);
    ELSIF v_op_type = 'increment' THEN
      -- ----------------------------------------------------------------
      -- 0018: debts.total_paid_cents is SERVER-DERIVED from the balance
      -- decrement (see this file's header). Two arms are inserted ahead of
      -- the unchanged generic arms below; everything that is not a debts
      -- money column still takes exactly the path it took in 0016.
      -- ----------------------------------------------------------------
      IF v_table = 'debts' AND v_field = 'total_paid_cents' THEN
        -- (b) The client's own +X op. The column is derived by the arm
        -- below now, so applying this on top would double-count the
        -- payment. Apply NOTHING to the row -- but the op is still
        -- ACCEPTED: the oplog row stays (so the op reaches every other
        -- device's pull stream and the seq sequence has no holes) and the
        -- answer is the unchanged `status:'applied', code:null` at the
        -- bottom of this savepoint. A rejection here would dead-letter the
        -- op on every build in the field, none of which knows a new code.
        NULL;
      ELSIF v_table = 'debts' AND v_field = 'outstanding_balance_cents'
            AND (v_delta)::numeric < 0 THEN
        -- (a) A payment. Build the balance expression ONCE -- byte-for-byte
        -- the generic arms' expression, clamp switch included -- and use it
        -- twice in ONE statement: once as the new balance, once to work out
        -- what the decrement ACTUALLY achieved.
        --
        -- Postgres evaluates every SET expression against the OLD row, so
        -- the bare `outstanding_balance_cents` in the second expression is
        -- the PRE-update balance: the credit is exactly
        -- `old_balance - new_balance`. Pay X against a debt owing X and
        -- total_paid gains X; pay X against a debt owing less (an
        -- overpayment, or a second device's concurrent payment that
        -- already cleared it) and total_paid gains only what was really
        -- owed -- 0 if the debt was already settled.
        --
        -- Single statement => atomic, and every caller already holds the
        -- per-household advisory lock, so no FOR UPDATE is needed.
        v_bal_expr := CASE
          WHEN v_clamp = 'floor_zero'
            THEN format('greatest(0, outstanding_balance_cents + (%L)::numeric)', v_delta)
          ELSE format('outstanding_balance_cents + (%L)::numeric', v_delta)
        END;
        EXECUTE format(
          'UPDATE public.debts SET outstanding_balance_cents = %1$s, '
          || 'total_paid_cents = total_paid_cents + (outstanding_balance_cents - (%1$s)) '
          || 'WHERE id = %2$L',
          v_bal_expr, v_row_id);
      ELSIF v_clamp = 'floor_zero' THEN
        EXECUTE format('UPDATE public.%I SET %I = greatest(0, %I + (%L)::numeric) WHERE id = %L',
                       v_table, v_field, v_field, v_delta, v_row_id);
      ELSE
        EXECUTE format('UPDATE public.%I SET %I = %I + (%L)::numeric WHERE id = %L',
                       v_table, v_field, v_field, v_delta, v_row_id);
      END IF;
    END IF;

    RETURN jsonb_build_object('op_id', v_op_id, 'status', 'applied', 'code', null);
  EXCEPTION WHEN OTHERS THEN
    -- Any other SQL error: the savepoint rollback already discarded this op's
    -- oplog row; report the SQLSTATE as the rejection code.
    RETURN jsonb_build_object('op_id', v_op_id, 'status', 'rejected', 'code', SQLSTATE);
  END;
END;
$fn$;
-- ---------------------------------------------------------------------------
-- Allowlist 2 of 2: public.sync_row_state (last fully defined in 0008).
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.sync_row_state(p_household_id text, p_table text, p_row_id text)
    RETURNS jsonb
    LANGUAGE plpgsql
    STABLE
    SECURITY DEFINER
    SET search_path = ''
    AS $fn$
DECLARE
  c_tables constant text[] := array['households', 'household_members', 'envelopes', 'envelope_contributions', 'transactions', 'debts', 'meter_readings', 'baby_steps', 'slip_queue', 'investment_accounts', 'investment_valuations'];
  v_row jsonb;
BEGIN
  IF NOT (p_table = ANY (c_tables)) THEN
    RAISE EXCEPTION 'unsupported table: %', p_table USING ERRCODE = '22023';
  END IF;
  IF NOT private.is_household_member(p_household_id) THEN
    RETURN NULL;
  END IF;
  IF p_table = 'households' THEN
    -- households has NO household_id column (a household IS its own scope — its
    -- id is the household id). Scope on the row's own id = p_household_id, the
    -- membership-verified scope, mirroring apply_one_op's households special-case
    -- (migration 0002). p_row_id is ignored: for a well-formed households op
    -- row_id = household_id, and scoping on the authenticated scope prevents
    -- ever returning a row outside the caller's household.
    EXECUTE format('SELECT to_jsonb(t) FROM public.households t WHERE t.id = %L',
                   p_household_id)
      INTO v_row;
  ELSE
    EXECUTE format('SELECT to_jsonb(t) FROM public.%I t WHERE t.id = %L AND t.household_id = %L',
                   p_table, p_row_id, p_household_id)
      INTO v_row;
  END IF;
  RETURN v_row;
END;
$fn$;
