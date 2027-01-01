# AI access (MCP server)

Lets an AI assistant — Claude Code, or Claude on the web — read this
household's budget and record spending, instead of you copying figures across
by hand.

## Getting a key on the phone

**Settings → AI access → New key.** Name it after the machine it is for
("Claude Code on my laptop"), press **Create key**, then copy the key while it
is on screen.

The plaintext is shown exactly once. The server stores only a SHA-256 digest of
it, so nothing — not the app, not the database, not support — can recover it
afterwards. Lose it and you issue another; that is the intended failure mode,
not a bug.

The same screen lists your keys with their prefix, when each was created and
when each was last used, and revokes any of them. Revocation takes effect on
the key's next use.

## Wiring it into an assistant

Add a remote MCP server pointing at the endpoint shown under **Where to paste
it** on that screen, with the key as a bearer token:

```
https://<your-project>.supabase.co/functions/v1/mcp
Authorization: Bearer accv2_mcp_...
```

For Claude Code:

```bash
claude mcp add --transport http accountingv2 \
  https://<your-project>.supabase.co/functions/v1/mcp \
  --header "Authorization: Bearer accv2_mcp_..."
```

## What a key can do

| Tool                     | Does                                                                  |
| ------------------------ | --------------------------------------------------------------------- |
| `list_envelopes`         | Envelopes for the current period, with allocated, spent and remaining |
| `list_transactions`      | Recent transactions                                                   |
| `list_debts`             | Debts and the snowball order                                          |
| `get_household_overview` | A single summary of the above                                         |
| `log_transaction`        | Records spending against an envelope                                  |
| `create_envelope`        | Creates an envelope                                                   |

A key is scoped to **one user and one household**. It cannot change your
password, invite anyone, alter household membership, or delete your account.

## How it is kept safe

**Only a digest is stored.** `public.mcp_api_keys` holds a SHA-256 of the key.
Column-level grants mean the `authenticated` role may insert a digest but can
never read one back, and can never re-point an existing key at a new secret —
so a stolen phone session cannot recover or retarget a key, only revoke it and
issue a new one. Row-level security stops anyone issuing a key for another
user.

**Writes go through the oplog, not direct table writes.** Every write the MCP
makes becomes an op applied by `public.sync_push`, exactly like a write made on
a phone, so offline devices converge instead of silently diverging. The edge
function cannot bypass this: it has no table-write path.

**Authorisation is resolved from the key, never from the request.** The edge
function calls `public.mcp_sync_push` with the key's digest. That function
looks up the user and household itself, refuses any op naming a different
household, and only then calls `sync_push`, which still performs its own
household-membership check. A request cannot name the user it would like to
act as.

**No signing secret anywhere.** An earlier design had the edge function mint
its own JWT using the project's legacy symmetric secret. That breaks the day
Supabase rotates to asymmetric signing keys, and breaks looking like a
permissions bug. `mcp_sync_push` sets the claims in the database instead, so
there is no secret to configure, leak or rotate.

## Related

- `supabase/functions/mcp/` — the server
- `supabase/migrations/0021_mcp_api_keys.sql` — the key store
- `supabase/migrations/0022_mcp_sync_push.sql` — the push path
- `src/domain/mcp/McpApiKeyService.ts` — key generation on the phone
- `src/presentation/screens/settings/McpAccessScreen.tsx` — the UI
