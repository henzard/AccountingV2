/**
 * AddInvestmentDialog — creates an investment ACCOUNT (its identity only).
 *
 * No value is asked for here on purpose. What an investment is worth is a
 * separate, dated fact that changes every month, so it is captured as a
 * statement against the account (see RecordValuationDialog). Asking for a
 * value here would invite exactly the "type a number into a field and treat it
 * as truth forever" pattern the valuation series exists to replace.
 */
import React, { useCallback, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { Button, Chip, Dialog, Portal, Text, TextInput } from 'react-native-paper';
import { db } from '../../../data/local/db';
import { AuditLogger } from '../../../data/audit/AuditLogger';
import { CreateInvestmentAccountUseCase } from '../../../domain/investments/CreateInvestmentAccountUseCase';
import {
  INVESTMENT_ACCOUNT_TYPES,
  INVESTMENT_TYPE_LABELS,
  type InvestmentAccountType,
} from '../../../domain/investments/InvestmentEntity';
import { useToastStore } from '../../stores/toastStore';
import { spacing } from '../../theme/tokens';
import { useAppTheme } from '../../theme/useAppTheme';

const audit = new AuditLogger(db);

export interface AddInvestmentDialogProps {
  visible: boolean;
  householdId: string;
  /** Closes the dialog. `created` is true only when a row was actually written. */
  onDone: (created: boolean) => void;
}

export function AddInvestmentDialog({
  visible,
  householdId,
  onDone,
}: AddInvestmentDialogProps): React.JSX.Element {
  const { colors } = useAppTheme();
  const enqueue = useToastStore((s) => s.enqueue);
  const [name, setName] = useState('');
  const [institution, setInstitution] = useState('');
  const [accountType, setAccountType] = useState<InvestmentAccountType>('tfsa');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const handleSave = useCallback(async (): Promise<void> => {
    setError(null);
    setBusy(true);
    try {
      const result = await new CreateInvestmentAccountUseCase(db, audit, {
        householdId,
        name,
        accountType,
        institution: institution.trim() === '' ? null : institution,
      }).execute();

      if (!result.success) {
        setError(result.error.message);
        return;
      }
      enqueue(`${result.data.name} added`, 'success');
      setName('');
      setInstitution('');
      setAccountType('tfsa');
      onDone(true);
    } finally {
      setBusy(false);
    }
  }, [accountType, enqueue, householdId, institution, name, onDone]);

  return (
    <Portal>
      <Dialog visible={visible} onDismiss={() => onDone(false)} testID="add-investment-dialog">
        <Dialog.Title>Add an investment</Dialog.Title>
        <Dialog.Content>
          <TextInput
            label="Name"
            value={name}
            onChangeText={setName}
            mode="outlined"
            placeholder="Satrix TFSA"
            testID="investment-name-input"
          />
          <Text variant="labelLarge" style={styles.label}>
            What kind?
          </Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <View style={styles.chips}>
              {INVESTMENT_ACCOUNT_TYPES.map((type) => (
                <Chip
                  key={type}
                  selected={accountType === type}
                  onPress={() => setAccountType(type)}
                  style={styles.chip}
                  testID={`investment-type-${type}`}
                >
                  {INVESTMENT_TYPE_LABELS[type]}
                </Chip>
              ))}
            </View>
          </ScrollView>
          <TextInput
            label="Where is it held? (optional)"
            value={institution}
            onChangeText={setInstitution}
            mode="outlined"
            placeholder="Easy Equities"
            style={styles.spaced}
            testID="investment-institution-input"
          />
          {error !== null && (
            <Text
              style={{ color: colors.error, marginTop: spacing.sm }}
              testID="add-investment-error"
            >
              {error}
            </Text>
          )}
        </Dialog.Content>
        <Dialog.Actions>
          <Button onPress={() => onDone(false)} testID="add-investment-cancel">
            Cancel
          </Button>
          <Button
            mode="contained"
            onPress={() => void handleSave()}
            disabled={name.trim() === '' || busy}
            loading={busy}
            testID="add-investment-save"
          >
            Add
          </Button>
        </Dialog.Actions>
      </Dialog>
    </Portal>
  );
}

const styles = StyleSheet.create({
  label: { marginTop: spacing.base, marginBottom: spacing.sm },
  chips: { flexDirection: 'row', gap: spacing.sm },
  chip: { marginRight: spacing.xs },
  spaced: { marginTop: spacing.base },
});
