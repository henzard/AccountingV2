/**
 * resolveOnboardingStatus — the signing-in-on-a-fresh-device case.
 *
 * The regression this guards: the completion marker was a device-local
 * AsyncStorage flag, so reinstalling or signing in on a second phone sent a
 * fully set-up household back through the onboarding wizard.
 *
 * The remote query's filters are asserted, not just its result: a resolver that
 * asked about the WRONG household would otherwise pass every test here while
 * letting a brand-new household skip onboarding because some other household
 * has envelopes. The local query's filters get the same treatment against a
 * real SQLite engine in tests/realsql/onboardingStatusScope.test.ts, which is
 * the only place a drizzle `where` can be checked rather than taken on trust.
 */

const mockIsOnboardingComplete = jest.fn();
const mockMarkOnboardingComplete = jest.fn();
const mockLocalLimit = jest.fn();
const mockRemoteResult = jest.fn();

/** Every filter the remote query applied, in order. */
let mockRemoteFilters: Array<[string, unknown]> = [];
let mockRemoteTable: string | null = null;
let mockRemoteSignal: AbortSignal | null = null;

jest.mock('../../storage/onboardingFlag', () => ({
  isOnboardingComplete: (...a: unknown[]) => mockIsOnboardingComplete(...a),
  markOnboardingComplete: (...a: unknown[]) => mockMarkOnboardingComplete(...a),
}));

jest.mock('../../../data/local/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: (...a: unknown[]) => mockLocalLimit(...a) }),
      }),
    }),
  },
}));

jest.mock('../../../data/remote/supabaseClient', () => ({
  supabase: {
    from: (table: string) => {
      mockRemoteTable = table;
      const builder: Record<string, unknown> = {};
      Object.assign(builder, {
        select: () => builder,
        eq: (column: string, value: unknown) => {
          mockRemoteFilters.push([column, value]);
          return builder;
        },
        is: (column: string, value: unknown) => {
          mockRemoteFilters.push([column, value]);
          return builder;
        },
        limit: () => builder,
        abortSignal: (signal: AbortSignal) => {
          mockRemoteSignal = signal;
          return mockRemoteResult();
        },
      });
      return builder;
    },
  },
}));

import {
  REMOTE_ENVELOPE_CHECK_TIMEOUT_MS,
  resolveOnboardingStatus,
} from '../resolveOnboardingStatus';

const USER = 'user-1';
const HH = 'hh-1';

describe('resolveOnboardingStatus', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRemoteFilters = [];
    mockRemoteTable = null;
    mockRemoteSignal = null;
    mockIsOnboardingComplete.mockResolvedValue(false);
    mockMarkOnboardingComplete.mockResolvedValue(undefined);
    mockLocalLimit.mockResolvedValue([]);
    mockRemoteResult.mockResolvedValue({ data: [], error: null });
  });

  it('honours the device flag without touching local or remote data', async () => {
    mockIsOnboardingComplete.mockResolvedValue(true);

    await expect(resolveOnboardingStatus(USER, HH)).resolves.toBe(true);
    expect(mockLocalLimit).not.toHaveBeenCalled();
    expect(mockRemoteResult).not.toHaveBeenCalled();
  });

  it('treats synced local envelopes as proof of setup when the flag is gone', async () => {
    mockLocalLimit.mockResolvedValue([{ id: 'env-1' }]);

    await expect(resolveOnboardingStatus(USER, HH)).resolves.toBe(true);
    // Local data answered it — no network round-trip needed.
    expect(mockRemoteResult).not.toHaveBeenCalled();
    expect(mockMarkOnboardingComplete).toHaveBeenCalledWith(USER, HH);
  });

  it('falls back to the server on a fresh install where sync has not landed', async () => {
    mockRemoteResult.mockResolvedValue({ data: [{ id: 'env-1' }], error: null });

    await expect(resolveOnboardingStatus(USER, HH)).resolves.toBe(true);
    expect(mockLocalLimit).toHaveBeenCalled();
    expect(mockMarkOnboardingComplete).toHaveBeenCalledWith(USER, HH);
  });

  it('asks the server about THIS household only, and only live envelopes', async () => {
    await resolveOnboardingStatus(USER, HH);

    expect(mockRemoteTable).toBe('envelopes');
    expect(mockRemoteFilters).toEqual([
      ['household_id', HH],
      ['deleted_at', null],
    ]);
  });

  it('runs onboarding for a genuinely new household with no envelopes anywhere', async () => {
    await expect(resolveOnboardingStatus(USER, HH)).resolves.toBe(false);
    expect(mockMarkOnboardingComplete).not.toHaveBeenCalled();
  });

  it('does not skip onboarding when the server errors and nothing is local', async () => {
    mockRemoteResult.mockResolvedValue({ data: null, error: { message: 'offline' } });

    await expect(resolveOnboardingStatus(USER, HH)).resolves.toBe(false);
  });

  // RootNavigator shows LoadingSplash while this resolver is pending and the
  // Supabase client has no request timeout, so an unbounded wait here is an
  // app that never leaves the splash screen.
  it('gives up on a stalled server check instead of hanging forever', async () => {
    mockRemoteResult.mockReturnValue(new Promise(() => {}));
    jest.useFakeTimers();
    try {
      const pending = resolveOnboardingStatus(USER, HH);
      await jest.advanceTimersByTimeAsync(REMOTE_ENVELOPE_CHECK_TIMEOUT_MS);

      await expect(pending).resolves.toBe(false);
      expect(mockRemoteSignal?.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not abort the request when the server answers in time', async () => {
    await resolveOnboardingStatus(USER, HH);
    expect(mockRemoteSignal?.aborted).toBe(false);
  });

  it('still resolves from server data when AsyncStorage throws', async () => {
    mockIsOnboardingComplete.mockRejectedValue(new Error('storage unavailable'));
    mockRemoteResult.mockResolvedValue({ data: [{ id: 'env-1' }], error: null });

    await expect(resolveOnboardingStatus(USER, HH)).resolves.toBe(true);
  });

  it('still resolves from server data when the local DB throws', async () => {
    mockLocalLimit.mockRejectedValue(new Error('no such table: envelopes'));
    mockRemoteResult.mockResolvedValue({ data: [{ id: 'env-1' }], error: null });

    await expect(resolveOnboardingStatus(USER, HH)).resolves.toBe(true);
  });

  it('returns true even if persisting the flag back fails', async () => {
    mockLocalLimit.mockResolvedValue([{ id: 'env-1' }]);
    mockMarkOnboardingComplete.mockRejectedValue(new Error('disk full'));

    await expect(resolveOnboardingStatus(USER, HH)).resolves.toBe(true);
  });
});
