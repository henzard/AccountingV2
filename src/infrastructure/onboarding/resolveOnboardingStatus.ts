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

import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../../data/local/db';
import { envelopes } from '../../data/local/schema';
import { supabase } from '../../data/remote/supabaseClient';
import { isOnboardingComplete, markOnboardingComplete } from '../storage/onboardingFlag';

async function hasLocalEnvelopes(householdId: string): Promise<boolean> {
  const rows = await db
    .select({ id: envelopes.id })
    .from(envelopes)
    .where(and(eq(envelopes.householdId, householdId), isNull(envelopes.deletedAt)))
    .limit(1);
  return rows.length > 0;
}

/** `null` when the check could not be made (offline, RLS error, ...). */
async function hasRemoteEnvelopes(householdId: string): Promise<boolean | null> {
  const { data, error } = await supabase
    .from('envelopes')
    .select('id')
    .eq('household_id', householdId)
    .is('deleted_at', null)
    .limit(1);
  if (error) return null;
  return (data?.length ?? 0) > 0;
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
    alreadySetUp = await hasLocalEnvelopes(householdId);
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
    // Non-fatal: the in-memory result still routes this launch correctly.
    await markOnboardingComplete(userId, householdId).catch(() => {});
    return true;
  }

  return false;
}
