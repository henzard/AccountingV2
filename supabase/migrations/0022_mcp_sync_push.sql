-- ============================================================================
-- 0022_mcp_sync_push.sql
--
-- Push oplog ops on behalf of the user who issued an MCP API key, without the
-- edge function having to mint a JWT.
--
-- WHY: public.sync_push authorises every op through
-- private.is_household_member(auth.uid()), and a service-role caller has
-- auth.uid() = NULL, so every op is rejected. The original design had the edge
-- function sign its own HS256 token with the project's legacy JWT secret. That
-- works only while the project keeps a symmetric secret; when Supabase rotates
-- it to asymmetric signing keys every MCP write fails, and fails looking like a
-- permissions bug. This function sets the claims itself, so there is no signing
-- secret anywhere in the path and nothing to configure or rotate.
--
-- WHY IT TAKES A KEY HASH AND NOT A USER ID: a function that pushed as any user
-- id handed to it would be a privilege-escalation primitive if it were ever
-- exposed. Taking the digest means the caller must already hold a valid key,
-- and the function resolves the identity itself.
--
-- WHY IT STILL CALLS sync_push: authorisation stays in one place. This function
-- adds the key's household scope; it does not re-implement membership.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.mcp_sync_push(p_key_hash text, p_ops jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id uuid;
  v_household_id text;
  v_result jsonb;
BEGIN
  IF jsonb_typeof(p_ops) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'ops_must_be_array' USING ERRCODE = '22023';
  END IF;

  SELECT user_id, household_id INTO v_user_id, v_household_id
  FROM public.mcp_api_keys
  WHERE key_hash = p_key_hash AND revoked_at IS NULL;

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'invalid_api_key' USING ERRCODE = '28000';
  END IF;

  -- Every op must name the key's own household. Without this the key's scope
  -- would not be enforced at all: sync_push checks the USER's membership, and a
  -- user may legitimately belong to several households, so a key scoped to one
  -- could otherwise write to another.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_ops) AS op
    WHERE op->>'household_id' IS DISTINCT FROM v_household_id
  ) THEN
    RAISE EXCEPTION 'household_scope_violation' USING ERRCODE = '42501';
  END IF;

  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('sub', v_user_id::text, 'role', 'authenticated', 'aud', 'authenticated')::text,
    true
  );

  SELECT public.sync_push(p_ops) INTO v_result;

  UPDATE public.mcp_api_keys SET last_used_at = now() WHERE key_hash = p_key_hash;

  RETURN v_result;
END $$;

REVOKE ALL ON FUNCTION public.mcp_sync_push(text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mcp_sync_push(text, jsonb) TO service_role;
