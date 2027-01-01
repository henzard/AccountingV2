/**
 * resolveOnboardingStatus — decides whether the onboarding wizard should run.
 *
 * Onboarding sets up a HOUSEHOLD (income, envelopes, payday), not a user. The
 * completion marker used to be an AsyncStorage flag only, which lives on the
 * device: reinstalling the app, clearing data, or signing in on a second phone
 * wiped it and forced a fully set-up household back through the wizard. Joining
 * an existing household already short-circuits this (JoinHouseholdScreen marks
 * the flag), so signing in to one you already belong to should behave the same.
 *
 * Resolution order, cheapest first:
 *   1. Device flag — set by FinishStep/JoinHouseholdScreen. Offline-safe.
 *   2. Local SQLite — envelopes already synced to this device prove the
 *      household was set up, even if the flag is gone.
 *   3. Supabase — the fresh-install case: signed in, but sync has not landed
 *      yet, so the local DB is still empty.
 *
 * Envelopes are the signal because creating a household does NOT seed any
 * (CreateHouseholdScreen writes the household row alone) — the first envelopes
 * appear in onboarding's AllocateEnvelopesStep. So "this household has at least
 * one envelope" means someone got through setup.
 *
 * Whenever a server or local check resolves true, the device flag is written
 * back, so the next cold start takes the offline fast path.
 *
 * On an unreachable server the answer is "not complete", matching the previous
 * behaviour. That path is rare: signing in requires the network, so a fresh
 * install that got this far can normally reach Supabase.
 */

import type { EnvelopeBalanceDb } from '../../data/local/balances/EnvelopeBalanceQuery';
import { db } from '../../data/local/db';
import { supabase } from '../../data/remote/supabaseClient';
import { householdHasLocalEnvelopes } from './householdHasLocalEnvelopes';
import { logger } from '../logging/Logger';
import { isOnboardingComplete, markOnboardingComplete } from '../storage/onboardingFlag';

/**
 * How long the server check may take before the answer is treated as unknown.
 *
 * RootNavigator renders LoadingSplash while this resolver is pending, and the
 * Supabase client sets no request timeout, so without a deadline a stalled
 * request (captive portal, dead cell data, half-open socket) leaves the app on
 * the splash screen for as long as the platform keeps the socket open — which
 * can be minutes. A user who cannot reach the server should get the wizard,
 * not an indefinite spinner.
 */
export const REMOTE_ENVELOPE_CHECK_TIMEOUT_MS = 8_000;

/** `null` when the check could not be made (offline, timed out, RLS error, ...). */
async function hasRemoteEnvelopes(householdId: string): Promise<boolean | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  // The race is belt-and-braces: abortSignal releases the socket, but aborting
  // is best-effort across platforms, so the deadline also settles the promise
  // itself. Either way the UI moves on.
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, REMOTE_ENVELOPE_CHECK_TIMEOUT_MS);
  });

  try {
    const result = await Promise.race([
      supabase
        .from('envelopes')
        .select('id')
        .eq('household_id', householdId)
        .is('deleted_at', null)
        .limit(1)
        .abortSignal(controller.signal),
      deadline,
    ]);

    if (!result) {
      logger.warn('[onboarding] remote envelope check timed out; treating as unknown');
      return null;
    }
    if (result.error) return null;
    return (result.data?.length ?? 0) > 0;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function resolveOnboardingStatus(
  userId: string,
  householdId: string,
): Promise<boolean> {
  try {
    if (await isOnboardingComplete(userId, householdId)) return true;
  } catch {
    // AsyncStorage unavailable — fall through to the data-derived checks.
  }

  let alreadySetUp = false;
  try {
    alreadySetUp = await householdHasLocalEnvelopes(db as EnvelopeBalanceDb, householdId);
  } catch {
    // Local DB not ready (first launch, migration in flight) — try the server.
  }

  if (!alreadySetUp) {
    let remote: boolean | null = null;
    try {
      remote = await hasRemoteEnvelopes(householdId);
    } catch {
      remote = null;
    }
    alreadySetUp = remote === true;
  }

  if (alreadySetUp) {
    // Non-fatal: the in-memory result still routes this launch correctly, so
    // the only cost is that the next cold start repeats the lookup. Logged
    // rather than swallowed so that repetition is explicable.
    await markOnboardingComplete(userId, householdId).catch((error: unknown) => {
      logger.warn(
        '[onboarding] could not persist the completion flag; next launch will re-resolve',
        {
          reason: error instanceof Error ? error.message : String(error),
        },
      );
    });
    return true;
  }

  return false;
}
