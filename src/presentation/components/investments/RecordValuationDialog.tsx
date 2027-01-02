/**
 * RecordValuationDialog — captures one statement: what an investment was worth
 * on a date, and how much had gone in by then.
 *
 * Contributions are asked for CUMULATIVELY ("total put in so far") rather than
 * as this month's deposit, because that is the figure a statement actually
 * prints. Asking for the monthly delta instead would mean one skipped month
 * understates the contribution base -- and therefore overstates growth --
 * permanently.
 */
import React, { useCallback, useState } from 'react';
import { StyleSheet } from 'react-native';
import { Button, Dialog, HelperText, Portal, Text, TextInput } from 'react-native-paper';
import { format } from 'date-fns';
import { db } from '../../../data/local/db';
import { AuditLogger } from '../../../data/audit/AuditLogger';
import { RecordInvestmentValuationUseCase } from '../../../domain/investments/RecordInvestmentValuationUseCase';
import { useToastStore } from '../../stores/toastStore';
import { formatCurrency } from '../../utils/currency';
import { parseMoneyInput } from '../../utils/parseMoneyInput';
import { spacing } from '../../theme/tokens';
import { useAppTheme } from '../../theme/useAppTheme';

const audit = new AuditLogger(db);

export interface RecordValuationDialogProps {
  visible: boolean;
  householdId: string;
  investmentAccountId: string;
  investmentName: string;
  /** The last known contributed total, prefilled so the user adjusts rather than retypes. */
  lastContributedCents: number | null;
  onDone: (recorded: boolean) => void;
}

export function RecordValuationDialog({
  visible,
  householdId,
  investmentAccountId,
  investmentName,
  lastContributedCents,
  onDone,
}: RecordValuationDialogProps): React.JSX.Element {
  const { colors } = useAppTheme();
  const enqueue = useToastStore((s) => s.enqueue);
  const [value, setValue] = useState('');
  const [contributed, setContributed] = useState(
    lastContributedCents === null ? '' : (lastContributedCents / 100).toFixed(2),
  );
  const [asOfDate, setAsOfDate] = useState(format(new Date(), 'yyyy-MM-dd'));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const handleSave = useCallback(async (): Promise<void> => {
    setError(null);
    const parsedValue = parseMoneyInput(value);
    if (!parsedValue.ok) {
      setError(parsedValue.error);
      return;
    }
    const parsedContributed = parseMoneyInput(contributed === '' ? '0' : contributed);
    if (!parsedContributed.ok) {
      setError(parsedContributed.error);
      return;
    }

    setBusy(true);
    try {
      const result = await new RecordInvestmentValuationUseCase(db, audit, {
        householdId,
        investmentAccountId,
        valueCents: parsedValue.cents,
        contributedCents: parsedContributed.cents,
        asOfDate,
      }).execute();

      if (!result.success) {
        setError(result.error.message);
        return;
      }
      enqueue(`${investmentName} is now ${formatCurrency(result.data.valueCents)}`, 'success');
      onDone(true);
    } finally {
      setBusy(false);
    }
  }, [
    asOfDate,
    contributed,
    enqueue,
    householdId,
    investmentAccountId,
    investmentName,
    onDone,
    value,
  ]);

  return (
    <Portal>
      <Dialog visible={visible} onDismiss={() => onDone(false)} testID="record-valuation-dialog">
        <Dialog.Title>{investmentName}</Dialog.Title>
        <Dialog.Content>
          <TextInput
            label="What is it worth now?"
            value={value}
            onChangeText={setValue}
            mode="outlined"
            keyboardType="decimal-pad"
            placeholder="42 500,00"
            testID="valuation-value-input"
          />
          <TextInput
            label="Total put in so far"
            value={contributed}
            onChangeText={setContributed}
            mode="outlined"
            keyboardType="decimal-pad"
            style={styles.spaced}
            testID="valuation-contributed-input"
          />
          <HelperText type="info" visible>
            The total contributed as at this statement, not just this month.
          </HelperText>
          <TextInput
            label="Statement date"
            value={asOfDate}
            onChangeText={setAsOfDate}
            mode="outlined"
            placeholder="YYYY-MM-DD"
            style={styles.spaced}
            testID="valuation-date-input"
          />
          {error !== null && (
            <Text style={{ color: colors.error, marginTop: spacing.sm }} testID="valuation-error">
              {error}
            </Text>
          )}
        </Dialog.Content>
        <Dialog.Actions>
          <Button onPress={() => onDone(false)} testID="valuation-cancel">
            Cancel
          </Button>
          <Button
            mode="contained"
            onPress={() => void handleSave()}
            disabled={value.trim() === '' || busy}
            loading={busy}
            testID="valuation-save"
          >
            Save
          </Button>
        </Dialog.Actions>
      </Dialog>
    </Portal>
  );
}

const styles = StyleSheet.create({
  spaced: { marginTop: spacing.base },
});
