/**
 * McpAccessScreen — issue and revoke the API keys that let an AI assistant
 * read this household's budget and record spending through the `mcp` edge
 * function.
 *
 * ── The one UX rule this screen exists to enforce ──────────────────────────
 * The plaintext key exists exactly once, here, for as long as this screen
 * holds it in state. Nothing stores it: not the database (which keeps only a
 * SHA-256 digest), not this component after dismissal, not a log. So the
 * reveal is deliberately hard to walk past — a full-width card, a copy button,
 * and a dismissal the user has to press on purpose. Navigating away loses the
 * key, which is why the warning says so before they can.
 *
 * ── Why there is no Share button ──────────────────────────────────────────
 * An OS share sheet hands the key to whatever app the user picks — a
 * messaging app, notes, a mail draft — where a long-lived credential for this
 * household's finances then persists in that app's storage and backups. Copy
 * keeps it on the clipboard, which is transient and is what a key is for.
 *
 * ── Why revoke is a confirm and create is not ──────────────────────────────
 * Creating a key is additive and costs nothing if it is a mis-tap — the user
 * can revoke it. Revoking breaks whatever is already configured against it, so
 * it goes through the shared destructive dialog with the key's name in the
 * message.
 *
 * Navigation note: registered in SettingsStackNavigator and navigation/types
 * as route `McpAccess` (no params). Props are declared locally so the screen
 * compiles independently of that wiring, matching DeleteAccountScreen.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, ScrollView, StyleSheet } from 'react-native';
import {
  Text,
  TextInput,
  Button,
  Surface,
  Card,
  List,
  Divider,
  HelperText,
  ActivityIndicator,
  IconButton,
  Chip,
} from 'react-native-paper';
import Constants from 'expo-constants';
import * as Clipboard from 'expo-clipboard';
import {
  getRandomBytesAsync,
  digestStringAsync,
  randomUUID,
  CryptoDigestAlgorithm,
} from 'expo-crypto';
import { supabase } from '../../../data/remote/supabaseClient';
import {
  McpApiKeyService,
  type McpApiKeySummary,
  type IssuedMcpApiKey,
} from '../../../domain/mcp/McpApiKeyService';
import { confirm } from '../../components/shared/ConfirmDialogHost';
import { useAppStore } from '../../stores/appStore';
import { useSyncStore } from '../../stores/syncStore';
import { radius, spacing } from '../../theme/tokens';
import { useAppTheme } from '../../theme/useAppTheme';

export interface McpAccessScreenProps {
  navigation?: { goBack: () => void };
  /** Injected by tests; defaults to the real service over the signed-in client. */
  service?: McpApiKeyService;
}

/** What a key can do, stated before the user makes one rather than after. */
const WHAT_A_KEY_CAN_DO: readonly string[] = [
  'Read your envelopes, transactions and debts for this household.',
  'Record new transactions and create envelopes, which appear on every device.',
  'Nothing else — it cannot change your password, invite anyone, or delete your account.',
];

function endpointUrl(): string {
  const base = (Constants.expoConfig?.extra?.supabaseUrl as string | undefined) ?? '';
  return base === '' ? '' : `${base.replace(/\/+$/, '')}/functions/v1/mcp`;
}

function defaultService(): McpApiKeyService {
  return new McpApiKeyService({
    client: supabase as unknown as ConstructorParameters<typeof McpApiKeyService>[0]['client'],
    randomBytes: getRandomBytesAsync,
    sha256Hex: (input) => digestStringAsync(CryptoDigestAlgorithm.SHA256, input),
    newId: randomUUID,
    now: () => new Date(),
  });
}

function formatDate(iso: string | null): string {
  if (iso === null) return 'never';
  const parsed = new Date(iso);
  // Guard against a malformed timestamp: toLocaleDateString on an Invalid Date
  // throws a RangeError on Android (the same fault that crashed SlipConfirm).
  if (Number.isNaN(parsed.getTime())) return 'unknown';
  return parsed.toLocaleDateString();
}

export const McpAccessScreen: React.FC<McpAccessScreenProps> = ({ navigation, service }) => {
  const { colors } = useAppTheme();
  const householdId = useAppStore((s) => s.householdId);
  const isOnline = useSyncStore((s) => s.isOnline);

  const [keys, setKeys] = useState<McpApiKeySummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issued, setIssued] = useState<IssuedMcpApiKey | null>(null);
  const [copied, setCopied] = useState(false);

  const keyService = service ?? defaultService();
  const url = endpointUrl();

  // Only the newest list request may paint. The initial load is still in
  // flight while the user can already create a key, so a slow first response
  // could land after the post-create refresh and replace the list with a
  // snapshot taken before the new key existed — hiding it, and with it its
  // revoke control, until the screen was reopened.
  const latestRequest = useRef(0);

  const refresh = useCallback(async (): Promise<void> => {
    setError(null);
    const request = ++latestRequest.current;
    try {
      const listed = await keyService.list();
      if (request === latestRequest.current) setKeys(listed);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load your keys.');
    } finally {
      setLoading(false);
    }
    // keyService is rebuilt each render when not injected; listing depends only
    // on the signed-in session, so it is deliberately not a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleCreate = async (): Promise<void> => {
    if (householdId === null || householdId === undefined || householdId === '') {
      setError('Join or create a household before issuing a key.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { data, error: userError } = await supabase.auth.getUser();
      if (userError) throw new Error(userError.message);
      const userId = data.user?.id;
      if (userId === undefined) throw new Error('You are signed out. Sign in and try again.');

      const result = await keyService.issue({ label, householdId, userId });
      setIssued(result);
      setLabel('');
      setCopied(false);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the key.');
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async (): Promise<void> => {
    if (issued === null) return;
    await Clipboard.setStringAsync(issued.plaintext);
    setCopied(true);
  };

  const handleRevoke = async (key: McpApiKeySummary): Promise<void> => {
    const confirmed = await confirm({
      title: 'Revoke this key?',
      message: `"${key.label}" will stop working immediately. Anything using it will lose access until you issue a new key.`,
      confirmLabel: 'Revoke',
      destructive: true,
    });
    if (!confirmed) return;

    setBusy(true);
    setError(null);
    try {
      await keyService.revoke(key.id);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke the key.');
    } finally {
      setBusy(false);
    }
  };

  // `issued === null` is part of this on purpose: a second key would overwrite
  // the revealed plaintext of the first, which is shown exactly once. The user
  // would be left holding an active credential they never saw — so the reveal
  // has to be dismissed before another key can be made.
  const canCreate = label.trim() !== '' && isOnline && !busy && issued === null;
  const active = keys.filter((key) => key.revokedAt === null);

  return (
    <ScrollView
      style={[styles.root, { backgroundColor: colors.background }]}
      contentContainerStyle={styles.content}
      testID="mcp-access-screen"
    >
      <Surface style={[styles.section, { backgroundColor: colors.surface }]} elevation={1}>
        <Text variant="titleMedium" style={styles.heading}>
          AI access
        </Text>
        <Text variant="bodyMedium" style={{ color: colors.onSurfaceVariant }}>
          Issue a key so an AI assistant — Claude Code, or Claude on the web — can work with this
          household&apos;s budget directly, instead of you copying figures across by hand.
        </Text>
        <View style={styles.bullets}>
          {WHAT_A_KEY_CAN_DO.map((line) => (
            <View key={line} style={styles.bulletRow}>
              <Text style={[styles.bullet, { color: colors.primary }]}>•</Text>
              <Text variant="bodySmall" style={{ color: colors.onSurfaceVariant, flex: 1 }}>
                {line}
              </Text>
            </View>
          ))}
        </View>
      </Surface>

      {issued !== null && (
        <Card
          style={[styles.revealCard, { borderColor: colors.primary }]}
          mode="outlined"
          testID="mcp-key-reveal"
        >
          <Card.Title title="Copy your key now" titleVariant="titleMedium" />
          <Card.Content>
            <Text variant="bodySmall" style={{ color: colors.error, marginBottom: spacing.sm }}>
              This is the only time it is shown. Leave this screen and it is gone for good — you
              would have to issue another.
            </Text>
            <Surface
              style={[styles.keyBox, { backgroundColor: colors.surfaceVariant }]}
              elevation={0}
            >
              <Text selectable style={styles.keyText} testID="mcp-key-plaintext">
                {issued.plaintext}
              </Text>
            </Surface>
            {copied && (
              <HelperText type="info" visible>
                Copied to the clipboard.
              </HelperText>
            )}
          </Card.Content>
          <Card.Actions>
            <Button mode="contained" onPress={handleCopy} testID="mcp-copy-key">
              Copy
            </Button>
            <Button
              onPress={() => {
                setIssued(null);
                setCopied(false);
              }}
              testID="mcp-dismiss-key"
            >
              Done
            </Button>
          </Card.Actions>
        </Card>
      )}

      <Surface style={[styles.section, { backgroundColor: colors.surface }]} elevation={1}>
        <Text variant="titleMedium" style={styles.heading}>
          New key
        </Text>
        <TextInput
          label="What is it for?"
          placeholder="Claude Code on my laptop"
          value={label}
          onChangeText={setLabel}
          mode="outlined"
          autoCapitalize="sentences"
          disabled={busy}
          testID="mcp-label-input"
        />
        <HelperText type="info" visible>
          A name you will recognise later, so you can revoke the right one.
        </HelperText>
        {!isOnline && (
          <HelperText type="error" visible testID="mcp-offline-notice">
            You are offline. A key has to be registered with the server, so this needs a connection.
          </HelperText>
        )}
        <Button
          mode="contained"
          onPress={handleCreate}
          disabled={!canCreate}
          loading={busy}
          style={styles.createButton}
          testID="mcp-create-key"
        >
          Create key
        </Button>
      </Surface>

      <Surface style={[styles.section, { backgroundColor: colors.surface }]} elevation={1}>
        <Text variant="titleMedium" style={styles.heading}>
          Your keys
        </Text>
        {loading ? (
          <ActivityIndicator style={styles.loader} testID="mcp-keys-loading" />
        ) : keys.length === 0 ? (
          <Text
            variant="bodyMedium"
            style={{ color: colors.onSurfaceVariant }}
            testID="mcp-keys-empty"
          >
            No keys yet. Create one above to connect an assistant.
          </Text>
        ) : (
          keys.map((key, index) => (
            <View key={key.id} testID={`mcp-key-row-${key.id}`}>
              {index > 0 && <Divider />}
              <List.Item
                title={key.label}
                titleStyle={
                  key.revokedAt !== null ? { textDecorationLine: 'line-through' } : undefined
                }
                description={`${key.keyPrefix}… · created ${formatDate(key.createdAt)} · last used ${formatDate(key.lastUsedAt)}`}
                descriptionNumberOfLines={2}
                left={(props) => (
                  <List.Icon
                    {...props}
                    icon={key.revokedAt === null ? 'key-variant' : 'key-off-outline'}
                  />
                )}
                right={() =>
                  key.revokedAt === null ? (
                    <IconButton
                      icon="trash-can-outline"
                      accessibilityLabel={`Revoke ${key.label}`}
                      disabled={busy}
                      onPress={() => void handleRevoke(key)}
                      testID={`mcp-revoke-${key.id}`}
                    />
                  ) : (
                    <Chip compact style={styles.revokedChip}>
                      Revoked
                    </Chip>
                  )
                }
              />
            </View>
          ))
        )}
      </Surface>

      {url !== '' && (
        <Surface style={[styles.section, { backgroundColor: colors.surface }]} elevation={1}>
          <Text variant="titleMedium" style={styles.heading}>
            Where to paste it
          </Text>
          <Text variant="bodySmall" style={{ color: colors.onSurfaceVariant }}>
            Add this as a remote MCP server in your assistant, using the key as a bearer token.
          </Text>
          <Surface
            style={[styles.keyBox, { backgroundColor: colors.surfaceVariant }]}
            elevation={0}
          >
            <Text selectable style={styles.keyText} testID="mcp-endpoint-url">
              {url}
            </Text>
          </Surface>
          <Button
            onPress={() => void Clipboard.setStringAsync(url)}
            testID="mcp-copy-endpoint"
            compact
          >
            Copy address
          </Button>
        </Surface>
      )}

      {error !== null && (
        <HelperText type="error" visible testID="mcp-error">
          {error}
        </HelperText>
      )}

      {active.length > 0 && (
        <Text
          variant="bodySmall"
          style={[styles.footer, { color: colors.onSurfaceVariant }]}
          testID="mcp-active-count"
        >
          {active.length === 1 ? '1 active key' : `${active.length} active keys`}. Revoke any you no
          longer use.
        </Text>
      )}

      {navigation !== undefined && (
        <Button onPress={navigation.goBack} style={styles.back}>
          Back
        </Button>
      )}
    </ScrollView>
  );
};

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { padding: spacing.md, paddingBottom: spacing.xl },
  section: {
    borderRadius: radius.md,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
  heading: { marginBottom: spacing.sm },
  bullets: { marginTop: spacing.sm },
  bulletRow: { flexDirection: 'row', marginBottom: spacing.xs },
  bullet: { marginRight: spacing.sm },
  revealCard: { marginBottom: spacing.md, borderWidth: 2 },
  keyBox: {
    borderRadius: radius.sm,
    padding: spacing.sm,
    marginTop: spacing.xs,
  },
  keyText: { fontFamily: 'monospace', fontSize: 13 },
  createButton: { marginTop: spacing.sm },
  loader: { marginVertical: spacing.md },
  revokedChip: { alignSelf: 'center' },
  footer: { marginTop: spacing.xs, textAlign: 'center' },
  back: { marginTop: spacing.md },
});
