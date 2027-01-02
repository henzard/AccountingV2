/**
 * InvestmentsScreen — what the household OWNS, beside what it spends
 * (envelopes) and what it owes (debts).
 *
 * Every figure here is DERIVED from the valuation series (see
 * InvestmentEntity.derivePortfolio). Nothing on this screen reads a stored
 * "current value", because there isn't one.
 */
import React, { useCallback, useState } from 'react';
import { FlatList, StyleSheet, View } from 'react-native';
import { Card, FAB, Text } from 'react-native-paper';
import { useFocusEffect } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useInvestments } from '../../hooks/useInvestments';
import { useAppStore } from '../../stores/appStore';
import { AddInvestmentDialog } from '../../components/investments/AddInvestmentDialog';
import { RecordValuationDialog } from '../../components/investments/RecordValuationDialog';
import { EmptyState } from '../../components/shared/EmptyState';
import { LoadingSkeletonList } from '../../components/shared/LoadingSkeletonList';
import { ScreenHeader } from '../../components/shared/ScreenHeader';
import { RefreshingBar } from '../../components/shared/RefreshingBar';
import { INVESTMENT_TYPE_LABELS } from '../../../domain/investments/InvestmentEntity';
import type { DerivedInvestment } from '../../../domain/investments/InvestmentEntity';
import { formatCurrency } from '../../utils/currency';
import { spacing } from '../../theme/tokens';
import { useAppTheme } from '../../theme/useAppTheme';
import type { DashboardStackParamList } from '../../navigation/types';

export type InvestmentsScreenProps = NativeStackScreenProps<DashboardStackParamList, 'Investments'>;

function growthLabel(derived: DerivedInvestment): string {
  if (derived.currentValueCents === null) return 'No statement yet';
  const growth = derived.growthCents ?? 0;
  const sign = growth >= 0 ? '+' : '';
  if (derived.growthPercent === null) {
    // Nothing contributed, so there is no percentage to show -- only the
    // absolute movement. Forcing one would print Infinity%.
    return `${sign}${formatCurrency(growth)}`;
  }
  return `${sign}${formatCurrency(growth)} (${sign}${derived.growthPercent.toFixed(1)}%)`;
}

export function InvestmentsScreen(_props: InvestmentsScreenProps): React.JSX.Element {
  const { colors } = useAppTheme();
  const householdId = useAppStore((s) => s.householdId) ?? '';
  const { portfolio, loading, refreshing, reload } = useInvestments(householdId);

  const [adding, setAdding] = useState(false);
  const [valuingId, setValuingId] = useState<string | null>(null);
  const valuing = portfolio.investments.find((i) => i.account.id === valuingId) ?? null;

  const handleAddDone = useCallback(
    (created: boolean): void => {
      setAdding(false);
      if (created) void reload();
    },
    [reload],
  );

  const handleValuationDone = useCallback(
    (recorded: boolean): void => {
      setValuingId(null);
      if (recorded) void reload();
    },
    [reload],
  );

  useFocusEffect(
    useCallback(() => {
      void reload();
    }, [reload]),
  );

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader eyebrow="What you own" title="Investments" />
      <RefreshingBar refreshing={refreshing} />

      {loading ? (
        <LoadingSkeletonList count={3} testID="investments-loading" />
      ) : portfolio.investments.length === 0 ? (
        <EmptyState
          title="No investments yet"
          body="Add a TFSA, ETF, share account, crypto wallet or property, then capture its value from each statement."
          testID="investments-empty"
        />
      ) : (
        <FlatList
          data={portfolio.investments}
          keyExtractor={(item) => item.account.id}
          ListHeaderComponent={
            <Card style={styles.total} testID="investments-total">
              <Card.Content>
                <Text variant="labelLarge">Total value</Text>
                <Text variant="headlineMedium" testID="investments-total-value">
                  {formatCurrency(portfolio.totalValueCents)}
                </Text>
                <Text
                  variant="bodyMedium"
                  style={{
                    color: portfolio.totalGrowthCents >= 0 ? colors.success : colors.error,
                  }}
                  testID="investments-total-growth"
                >
                  {portfolio.totalGrowthCents >= 0 ? '+' : ''}
                  {formatCurrency(portfolio.totalGrowthCents)}
                  {portfolio.totalGrowthPercent === null
                    ? ''
                    : ` (${portfolio.totalGrowthCents >= 0 ? '+' : ''}${portfolio.totalGrowthPercent.toFixed(1)}%)`}
                </Text>
                {portfolio.unvaluedCount > 0 && (
                  <Text variant="bodySmall" style={styles.unvalued} testID="investments-unvalued">
                    {portfolio.unvaluedCount}{' '}
                    {portfolio.unvaluedCount === 1 ? 'investment has' : 'investments have'} no
                    statement yet, so {portfolio.unvaluedCount === 1 ? 'it is' : 'they are'} not in
                    this total.
                  </Text>
                )}
              </Card.Content>
            </Card>
          }
          renderItem={({ item }) => (
            <Card
              style={styles.card}
              onPress={() => setValuingId(item.account.id)}
              testID={`investment-card-${item.account.id}`}
            >
              <Card.Content>
                <Text variant="titleMedium">{item.account.name}</Text>
                <Text variant="bodySmall">
                  {INVESTMENT_TYPE_LABELS[item.account.accountType] ?? item.account.accountType}
                  {item.account.institution === null ? '' : ` · ${item.account.institution}`}
                </Text>
                <Text variant="headlineSmall" style={styles.value}>
                  {item.currentValueCents === null ? '—' : formatCurrency(item.currentValueCents)}
                </Text>
                <Text
                  variant="bodyMedium"
                  style={{
                    color:
                      item.currentValueCents === null
                        ? colors.onSurfaceVariant
                        : (item.growthCents ?? 0) >= 0
                          ? colors.success
                          : colors.error,
                  }}
                  testID={`investment-growth-${item.account.id}`}
                >
                  {growthLabel(item)}
                </Text>
                {item.asOfDate !== null && (
                  <Text variant="bodySmall" style={styles.asOf}>
                    As at {item.asOfDate}
                  </Text>
                )}
              </Card.Content>
            </Card>
          )}
          contentContainerStyle={styles.list}
          testID="investments-list"
        />
      )}

      <FAB
        icon="plus"
        label="Add investment"
        style={[styles.fab, { backgroundColor: colors.primary }]}
        color={colors.onPrimary}
        onPress={() => setAdding(true)}
        testID="add-investment-fab"
      />

      {adding && <AddInvestmentDialog visible householdId={householdId} onDone={handleAddDone} />}

      {valuing !== null && (
        <RecordValuationDialog
          visible
          householdId={householdId}
          investmentAccountId={valuing.account.id}
          investmentName={valuing.account.name}
          lastContributedCents={valuing.contributedCents}
          onDone={handleValuationDone}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  list: { padding: spacing.base, paddingBottom: spacing.xl + 56 + spacing.md },
  total: { marginBottom: spacing.base },
  card: { marginBottom: spacing.md },
  value: { marginTop: spacing.sm },
  asOf: { marginTop: spacing.xs },
  unvalued: { marginTop: spacing.sm },
  fab: { position: 'absolute', right: spacing.base, bottom: spacing.xl },
});
