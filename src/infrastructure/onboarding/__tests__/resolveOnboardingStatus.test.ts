/**
 * resolveOnboardingStatus — the signing-in-on-a-fresh-device case.
 *
 * The regression this guards: the completion marker was a device-local
 * AsyncStorage flag, so reinstalling or signing in on a second phone sent a
 * fully set-up household back through the onboarding wizard.
 */

const mockIsOnboardingComplete = jest.fn();
const mockMarkOnboardingComplete = jest.fn();
const mockLocalLimit = jest.fn();
const mockRemoteLimit = jest.fn();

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
    from: () => ({
      select: () => ({
        eq: () => ({
          is: () => ({ limit: (...a: unknown[]) => mockRemoteLimit(...a) }),
        }),
      }),
    }),
  },
}));

import { resolveOnboardingStatus } from '../resolveOnboardingStatus';

const USER = 'user-1';
const HH = 'hh-1';

describe('resolveOnboardingStatus', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsOnboardingComplete.mockResolvedValue(false);
    mockMarkOnboardingComplete.mockResolvedValue(undefined);
    mockLocalLimit.mockResolvedValue([]);
    mockRemoteLimit.mockResolvedValue({ data: [], error: null });
  });

  it('honours the device flag without touching local or remote data', async () => {
    mockIsOnboardingComplete.mockResolvedValue(true);

    await expect(resolveOnboardingStatus(USER, HH)).resolves.toBe(true);
    expect(mockLocalLimit).not.toHaveBeenCalled();
    expect(mockRemoteLimit).not.toHaveBeenCalled();
  });

  it('treats synced local envelopes as proof of setup when the flag is gone', async () => {
    mockLocalLimit.mockResolvedValue([{ id: 'env-1' }]);

    await expect(resolveOnboardingStatus(USER, HH)).resolves.toBe(true);
    // Local data answered it — no network round-trip needed.
    expect(mockRemoteLimit).not.toHaveBeenCalled();
    expect(mockMarkOnboardingComplete).toHaveBeenCalledWith(USER, HH);
  });

  it('falls back to the server on a fresh install where sync has not landed', async () => {
    mockRemoteLimit.mockResolvedValue({ data: [{ id: 'env-1' }], error: null });

    await expect(resolveOnboardingStatus(USER, HH)).resolves.toBe(true);
    expect(mockLocalLimit).toHaveBeenCalled();
    expect(mockMarkOnboardingComplete).toHaveBeenCalledWith(USER, HH);
  });

  it('runs onboarding for a genuinely new household with no envelopes anywhere', async () => {
    await expect(resolveOnboardingStatus(USER, HH)).resolves.toBe(false);
    expect(mockMarkOnboardingComplete).not.toHaveBeenCalled();
  });

  it('does not skip onboarding when the server errors and nothing is local', async () => {
    mockRemoteLimit.mockResolvedValue({ data: null, error: { message: 'offline' } });

    await expect(resolveOnboardingStatus(USER, HH)).resolves.toBe(false);
  });

  it('still resolves from server data when AsyncStorage throws', async () => {
    mockIsOnboardingComplete.mockRejectedValue(new Error('storage unavailable'));
    mockRemoteLimit.mockResolvedValue({ data: [{ id: 'env-1' }], error: null });

    await expect(resolveOnboardingStatus(USER, HH)).resolves.toBe(true);
  });

  it('still resolves from server data when the local DB throws', async () => {
    mockLocalLimit.mockRejectedValue(new Error('no such table: envelopes'));
    mockRemoteLimit.mockResolvedValue({ data: [{ id: 'env-1' }], error: null });

    await expect(resolveOnboardingStatus(USER, HH)).resolves.toBe(true);
  });

  it('returns true even if persisting the flag back fails', async () => {
    mockLocalLimit.mockResolvedValue([{ id: 'env-1' }]);
    mockMarkOnboardingComplete.mockRejectedValue(new Error('disk full'));

    await expect(resolveOnboardingStatus(USER, HH)).resolves.toBe(true);
  });
});
