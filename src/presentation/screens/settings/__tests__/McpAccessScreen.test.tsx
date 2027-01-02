/**
 * McpAccessScreen.test.tsx
 *
 * The behaviour worth pinning is the reveal contract: the plaintext is shown
 * once, is not on screen before it is issued, and is gone once dismissed.
 * Revocation must go through the destructive confirm, and the offline state
 * must stop a create that could not succeed.
 */
import React from 'react';
import { render, fireEvent, waitFor } from '@testing-library/react-native';

// ─── confirm() mock (ConfirmDialogHost) ───────────────────────────────────
const mockConfirm = jest.fn();
jest.mock('../../../components/shared/ConfirmDialogHost', () => ({
  confirm: (...args: unknown[]) => mockConfirm(...args),
}));

// ─── syncStore mock (mutable so each test can shape connectivity) ─────────
let mockSyncState = { isOnline: true };
jest.mock('../../../stores/syncStore', () => ({
  useSyncStore: Object.assign(
    jest.fn((selector: (s: typeof mockSyncState) => unknown) => selector(mockSyncState)),
    { getState: () => mockSyncState },
  ),
}));

// ─── appStore mock (household scope) ──────────────────────────────────────
let mockAppState: { householdId: string | null } = { householdId: 'hh-1' };
jest.mock('../../../stores/appStore', () => ({
  useAppStore: Object.assign(
    jest.fn((selector: (s: typeof mockAppState) => unknown) => selector(mockAppState)),
    { getState: () => mockAppState },
  ),
}));

// ─── Infrastructure the screen imports ────────────────────────────────────
const mockGetUser = jest.fn();
jest.mock('../../../../data/remote/supabaseClient', () => ({
  supabase: { auth: { getUser: (...a: unknown[]) => mockGetUser(...a) } },
}));

const mockSetString = jest.fn();
jest.mock('expo-clipboard', () => ({ setStringAsync: (s: string) => mockSetString(s) }));

jest.mock('expo-crypto', () => ({
  getRandomBytesAsync: jest.fn(),
  digestStringAsync: jest.fn(),
  randomUUID: jest.fn(() => 'generated-uuid'),
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
}));

jest.mock('expo-constants', () => ({
  __esModule: true,
  default: { expoConfig: { extra: { supabaseUrl: 'https://proj.supabase.co' } } },
}));

import { McpAccessScreen } from '../McpAccessScreen';
import type { McpApiKeyService, McpApiKeySummary } from '../../../../domain/mcp/McpApiKeyService';

const KEY_ROW: McpApiKeySummary = {
  id: 'k1',
  label: 'Laptop',
  keyPrefix: 'accv2_mcp_0011',
  createdAt: '2027-01-01T00:00:00.000Z',
  lastUsedAt: null,
  revokedAt: null,
};

const PLAINTEXT = `accv2_mcp_${'ab'.repeat(32)}`;

function fakeService(overrides: Partial<McpApiKeyService> = {}): McpApiKeyService {
  return {
    list: jest.fn().mockResolvedValue([]),
    issue: jest.fn().mockResolvedValue({ plaintext: PLAINTEXT, summary: KEY_ROW }),
    revoke: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as McpApiKeyService;
}

/**
 * Render and wait for the initial load to finish.
 *
 * Waits on an element that APPEARS rather than on the spinner disappearing:
 * per the note in SyncHealthScreen.test.tsx, a `waitFor` whose assertion is
 * "this is now null" has nothing to retry on and simply times out. Pass the
 * testID of whatever the loaded state renders — the empty notice, or a key row.
 */
async function renderLoaded(
  service: McpApiKeyService,
  loadedTestId = 'mcp-keys-empty',
): Promise<ReturnType<typeof render>> {
  const utils = render(<McpAccessScreen service={service} />);
  await utils.findByTestId(loadedTestId);
  return utils;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSyncState = { isOnline: true };
  mockAppState = { householdId: 'hh-1' };
  mockConfirm.mockResolvedValue(true);
  mockGetUser.mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null });
});

describe('McpAccessScreen — the reveal contract', () => {
  it('shows no key until one is issued', async () => {
    const { queryByTestId } = await renderLoaded(fakeService());
    expect(queryByTestId('mcp-key-reveal')).toBeNull();
  });

  it('reveals the plaintext once after creating a key', async () => {
    const service = fakeService();
    const { getByTestId } = await renderLoaded(service);

    fireEvent.changeText(getByTestId('mcp-label-input'), 'Laptop');
    fireEvent.press(getByTestId('mcp-create-key'));

    await waitFor(() => expect(getByTestId('mcp-key-plaintext')).toBeTruthy());
    expect(getByTestId('mcp-key-plaintext').props.children).toBe(PLAINTEXT);
    expect(service.issue).toHaveBeenCalledWith({
      label: 'Laptop',
      householdId: 'hh-1',
      userId: 'user-1',
    });
  });

  it('removes the plaintext from the screen once dismissed', async () => {
    const { getByTestId, queryByTestId } = await renderLoaded(fakeService());

    fireEvent.changeText(getByTestId('mcp-label-input'), 'Laptop');
    fireEvent.press(getByTestId('mcp-create-key'));
    await waitFor(() => expect(getByTestId('mcp-key-plaintext')).toBeTruthy());

    fireEvent.press(getByTestId('mcp-dismiss-key'));
    await waitFor(() => expect(queryByTestId('mcp-key-plaintext')).toBeNull());
  });

  it('copies the plaintext, not the prefix, to the clipboard', async () => {
    const { getByTestId } = await renderLoaded(fakeService());

    fireEvent.changeText(getByTestId('mcp-label-input'), 'Laptop');
    fireEvent.press(getByTestId('mcp-create-key'));
    await waitFor(() => expect(getByTestId('mcp-copy-key')).toBeTruthy());

    fireEvent.press(getByTestId('mcp-copy-key'));
    await waitFor(() => expect(mockSetString).toHaveBeenCalledWith(PLAINTEXT));
  });

  it('clears the label so a second key cannot be created by a stray tap', async () => {
    const { getByTestId } = await renderLoaded(fakeService());

    fireEvent.changeText(getByTestId('mcp-label-input'), 'Laptop');
    fireEvent.press(getByTestId('mcp-create-key'));
    await waitFor(() => expect(getByTestId('mcp-key-plaintext')).toBeTruthy());

    expect(getByTestId('mcp-label-input').props.value).toBe('');
    expect(getByTestId('mcp-create-key').props.accessibilityState.disabled).toBe(true);
  });
});

describe('McpAccessScreen — the reveal cannot be overwritten', () => {
  it('refuses a second key while the first plaintext is still on screen', async () => {
    const service = fakeService();
    const { getByTestId } = await renderLoaded(service);

    fireEvent.changeText(getByTestId('mcp-label-input'), 'Laptop');
    fireEvent.press(getByTestId('mcp-create-key'));
    await waitFor(() => expect(getByTestId('mcp-key-plaintext')).toBeTruthy());

    // A second key would replace the revealed plaintext, leaving the user
    // holding an active credential they never saw.
    fireEvent.changeText(getByTestId('mcp-label-input'), 'Desktop');
    expect(getByTestId('mcp-create-key').props.accessibilityState.disabled).toBe(true);
    fireEvent.press(getByTestId('mcp-create-key'));
    expect(service.issue).toHaveBeenCalledTimes(1);
  });

  it('allows the next key once the reveal is dismissed', async () => {
    const service = fakeService();
    const { getByTestId } = await renderLoaded(service);

    fireEvent.changeText(getByTestId('mcp-label-input'), 'Laptop');
    fireEvent.press(getByTestId('mcp-create-key'));
    await waitFor(() => expect(getByTestId('mcp-key-plaintext')).toBeTruthy());

    fireEvent.press(getByTestId('mcp-dismiss-key'));
    fireEvent.changeText(getByTestId('mcp-label-input'), 'Desktop');
    expect(getByTestId('mcp-create-key').props.accessibilityState.disabled).toBe(false);
  });

  it('a slow initial list cannot hide a key created while it was loading', async () => {
    // The initial load resolves LAST, with a snapshot taken before the new key
    // existed. Without the request guard it would paint over the refresh and
    // the new key would vanish from the list, revoke control and all.
    let releaseInitial: (rows: McpApiKeySummary[]) => void = () => {};
    const initial = new Promise<McpApiKeySummary[]>((resolve) => {
      releaseInitial = resolve;
    });
    const list = jest.fn().mockReturnValueOnce(initial).mockResolvedValue([KEY_ROW]);
    const service = fakeService({ list });

    const { getByTestId, findByTestId } = render(<McpAccessScreen service={service} />);

    fireEvent.changeText(getByTestId('mcp-label-input'), 'Laptop');
    fireEvent.press(getByTestId('mcp-create-key'));
    await findByTestId('mcp-key-row-k1');

    // The stale initial response lands now, empty.
    releaseInitial([]);
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));

    expect(getByTestId('mcp-key-row-k1')).toBeTruthy();
  });
});

describe('McpAccessScreen — creating', () => {
  it('keeps the button disabled until the key is named', async () => {
    const { getByTestId } = await renderLoaded(fakeService());

    expect(getByTestId('mcp-create-key').props.accessibilityState.disabled).toBe(true);
    fireEvent.changeText(getByTestId('mcp-label-input'), 'Laptop');
    expect(getByTestId('mcp-create-key').props.accessibilityState.disabled).toBe(false);
  });

  it('refuses while offline and says why', async () => {
    mockSyncState = { isOnline: false };
    const service = fakeService();
    const { getByTestId } = await renderLoaded(service);

    fireEvent.changeText(getByTestId('mcp-label-input'), 'Laptop');
    expect(getByTestId('mcp-offline-notice')).toBeTruthy();
    expect(getByTestId('mcp-create-key').props.accessibilityState.disabled).toBe(true);
    expect(service.issue).not.toHaveBeenCalled();
  });

  it('refuses without a household rather than issuing an unusable key', async () => {
    mockAppState = { householdId: null };
    const service = fakeService();
    const { getByTestId } = await renderLoaded(service);

    fireEvent.changeText(getByTestId('mcp-label-input'), 'Laptop');
    fireEvent.press(getByTestId('mcp-create-key'));

    await waitFor(() => expect(getByTestId('mcp-error')).toBeTruthy());
    expect(service.issue).not.toHaveBeenCalled();
  });

  it('reports a failure instead of showing a key that was never stored', async () => {
    const service = fakeService({
      issue: jest.fn().mockRejectedValue(new Error('server said no')),
    });
    const { getByTestId, queryByTestId } = await renderLoaded(service);

    fireEvent.changeText(getByTestId('mcp-label-input'), 'Laptop');
    fireEvent.press(getByTestId('mcp-create-key'));

    await waitFor(() => expect(getByTestId('mcp-error')).toBeTruthy());
    expect(queryByTestId('mcp-key-plaintext')).toBeNull();
  });
});

describe('McpAccessScreen — listing and revoking', () => {
  it('lists existing keys with their prefix', async () => {
    const service = fakeService({ list: jest.fn().mockResolvedValue([KEY_ROW]) });
    const { getByText } = await renderLoaded(service, 'mcp-key-row-k1');
    expect(getByText('Laptop')).toBeTruthy();
    expect(getByText(/accv2_mcp_0011/)).toBeTruthy();
  });

  it('revokes only after the destructive confirm is accepted', async () => {
    const service = fakeService({ list: jest.fn().mockResolvedValue([KEY_ROW]) });
    const { getByTestId } = await renderLoaded(service, 'mcp-key-row-k1');

    fireEvent.press(getByTestId('mcp-revoke-k1'));

    await waitFor(() => expect(service.revoke).toHaveBeenCalledWith('k1'));
    expect(mockConfirm).toHaveBeenCalledWith(
      expect.objectContaining({ destructive: true, message: expect.stringContaining('Laptop') }),
    );
  });

  it('does not revoke when the confirm is declined', async () => {
    mockConfirm.mockResolvedValue(false);
    const service = fakeService({ list: jest.fn().mockResolvedValue([KEY_ROW]) });
    const { getByTestId } = await renderLoaded(service, 'mcp-key-row-k1');

    fireEvent.press(getByTestId('mcp-revoke-k1'));

    await waitFor(() => expect(mockConfirm).toHaveBeenCalled());
    expect(service.revoke).not.toHaveBeenCalled();
  });

  it('offers no revoke control for an already-revoked key', async () => {
    const revoked = { ...KEY_ROW, revokedAt: '2027-01-02T00:00:00.000Z' };
    const service = fakeService({ list: jest.fn().mockResolvedValue([revoked]) });
    const { queryByTestId, getByText } = await renderLoaded(service, 'mcp-key-row-k1');
    expect(queryByTestId('mcp-revoke-k1')).toBeNull();
    expect(getByText('Revoked')).toBeTruthy();
  });

  it('counts only active keys', async () => {
    const service = fakeService({
      list: jest
        .fn()
        .mockResolvedValue([KEY_ROW, { ...KEY_ROW, id: 'k2', revokedAt: '2027-01-02T00:00:00Z' }]),
    });
    const { getByTestId } = await renderLoaded(service, 'mcp-key-row-k1');
    expect(getByTestId('mcp-active-count').props.children.join('')).toContain('1 active key');
  });

  it('surfaces a load failure', async () => {
    const service = fakeService({ list: jest.fn().mockRejectedValue(new Error('offline')) });
    const { getByTestId } = await renderLoaded(service);
    expect(getByTestId('mcp-error')).toBeTruthy();
  });

  it('survives a malformed timestamp instead of crashing like SlipConfirm did', async () => {
    const service = fakeService({
      list: jest.fn().mockResolvedValue([{ ...KEY_ROW, createdAt: 'not-a-date' }]),
    });
    const { getByText } = await renderLoaded(service, 'mcp-key-row-k1');
    expect(getByText(/created unknown/)).toBeTruthy();
  });
});

describe('McpAccessScreen — setup help', () => {
  it('shows the endpoint built from the configured project URL', async () => {
    const { getByTestId } = await renderLoaded(fakeService());
    expect(getByTestId('mcp-endpoint-url').props.children).toBe(
      'https://proj.supabase.co/functions/v1/mcp',
    );
  });
});
