-- ============================================================================
-- 0023_mcp_revocation_one_way.sql
--
-- Make revoking an MCP API key irreversible from the client.
--
-- THE HOLE: 0021 granted UPDATE (label, revoked_at) with a policy that only
-- pinned user_id, so a client could write revoked_at = NULL and bring a revoked
-- key back to life. The case that matters: a user revokes a key because the
-- machine holding it was compromised, and whoever holds that machine's session
-- -- or the compromised client itself -- un-revokes it and the old plaintext
-- works again. Revocation has to be one-way or it is not a safety control.
--
-- WHY NOT A SECOND POLICY: the obvious shape is one policy for not-yet-revoked
-- rows and another requiring revoked rows stay revoked. That does NOT work.
-- Permissive policies are OR-ed on WITH CHECK as well as USING, so the
-- permissive policy covering live rows would accept the un-revoked new row and
-- the restriction would never bite.
--
-- WHAT THIS DOES INSTEAD: USING excludes already-revoked rows, so a revoked row
-- cannot be updated by a client at all. Revocation becomes terminal.
--
-- THE TRADE-OFF, stated rather than discovered later: a revoked key can no
-- longer be renamed. That is accepted -- the label of a dead key is not worth a
-- trigger, and "revoked keys are frozen" is easier to reason about than a
-- partially mutable tombstone. service_role keeps ALL, so the edge function's
-- last_used_at bump is unaffected.
-- ============================================================================

DROP POLICY IF EXISTS mcp_api_keys_update ON public.mcp_api_keys;

CREATE POLICY mcp_api_keys_update ON public.mcp_api_keys
  FOR UPDATE TO authenticated
  USING (
    user_id = (select auth.uid())
    AND revoked_at IS NULL
  )
  WITH CHECK (user_id = (select auth.uid()));
