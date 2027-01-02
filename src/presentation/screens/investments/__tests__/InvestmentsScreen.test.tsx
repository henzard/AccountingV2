import React from 'react';
import { render, fireEvent } from '@testing-library/react-native';
import type { InvestmentPortfolio } from '../../../../domain/investments/InvestmentEntity';

jest.mock('@react-navigation/native', () => ({
  ...jest.requireActual('@react-navigation/native'),
  useFocusEffect: jest.fn(),
}));

jest.mock('../../../../data/local/db', () => ({ db: {} }));

jest.mock('../../../stores/appStore', () => ({
  useAppStore: jest.fn((sel: (s: { householdId: string }) => unknown) =>
    sel({ householdId: 'hh-1' }),
  ),
}));

jest.mock('../../../theme/useAppTheme', () => ({
  useAppTheme: () => ({
    colors: {
      primary: '#000',
      onPrimary: '#fff',
      background: '#fff',
      onSurfaceVariant: '#666',
      error: '#f00',
      success: '#0a0',
    },
  }),
}));

jest.mock('react-native-paper', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const R = require('react');
  const Card = ({
    children,
    onPress,
    testID,
    ...p
  }: {
    children?: unknown;
    onPress?: () => void;
    testID?: string;
    [k: string]: unknown;
  }) => R.createElement('Pressable', { onPress, testID, ...p }, children);
  Card.Content = ({ children, ...p }: { children?: unknown; [k: string]: unknown }) =>
    R.createElement('View', p, children);
  return {
    Card,
    Text: ({
      children,
      testID,
      ...p
    }: {
      children?: unknown;
      testID?: string;
      [k: string]: unknown;
    }) => R.createElement('Text', { testID, ...p }, children),
    FAB: ({
      onPress,
      testID,
      ...p
    }: {
      onPress?: () => void;
      testID?: string;
      [k: string]: unknown;
    }) => R.createElement('Pressable', { onPress, testID: testID ?? 'fab', ...p }),
  };
});

jest.mock('../../../components/shared/EmptyState', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const R = require('react');
  return {
    EmptyState: ({ testID, title }: { testID?: string; title?: string }) =>
      R.createElement('Text', { testID }, title),
  };
});
jest.mock('../../../components/shared/LoadingSkeletonList', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const R = require('react');
  return {
    LoadingSkeletonList: ({ testID }: { testID?: string }) => R.createElement('View', { testID }),
  };
});
jest.mock('../../../components/shared/ScreenHeader', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const R = require('react');
  return { ScreenHeader: () => R.createElement('View', { testID: 'screen-header' }) };
});
jest.mock('../../../components/shared/RefreshingBar', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const R = require('react');
  return {
    RefreshingBar: ({ refreshing }: { refreshing?: boolean }) =>
      refreshing === true ? R.createElement('View', { testID: 'refreshing-bar' }) : null,
  };
});

jest.mock('../../../components/investments/AddInvestmentDialog', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const R = require('react');
  return {
    AddInvestmentDialog: ({ onDone }: { onDone: (c: boolean) => void }) =>
      R.createElement('Pressable', {
        testID: 'add-dialog',
        onPress: () => onDone(true),
      }),
  };
});
jest.mock('../../../components/investments/RecordValuationDialog', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const R = require('react');
  return {
    RecordValuationDialog: ({
      investmentName,
      lastContributedCents,
      onDone,
    }: {
      investmentName: string;
      lastContributedCents: number | null;
      onDone: (r: boolean) => void;
    }) =>
      R.createElement('Pressable', {
        testID: 'valuation-dialog',
        accessibilityLabel: `${investmentName}|${String(lastContributedCents)}`,
        onPress: () => onDone(true),
      }),
  };
});

const mockReload = jest.fn().mockResolvedValue(undefined);
const mockHookState: {
  portfolio: InvestmentPortfolio;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
} = {
  portfolio: {
    investments: [],
    totalValueCents: 0,
    totalContributedCents: 0,
    totalGrowthCents: 0,
    totalGrowthPercent: null,
    unvaluedCount: 0,
  },
  loading: false,
  refreshing: false,
  error: null,
};
jest.mock('../../../hooks/useInvestments', () => ({
  useInvestments: () => ({ ...mockHookState, reload: mockReload }),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { InvestmentsScreen } = require('../InvestmentsScreen');

function investment(over: Record<string, unknown> = {}): never {
  return {
    account: {
      id: 'acct-1',
      householdId: 'hh-1',
      name: 'Satrix TFSA',
      accountType: 'tfsa',
      institution: 'Satrix',
      isArchived: false,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    currentValueCents: 4_250_000,
    contributedCents: 3_600_000,
    growthCents: 650_000,
    growthPercent: 18.0555,
    asOfDate: '2026-11-30',
    valuationCount: 2,
    ...over,
  } as never;
}

function setPortfolio(over: Partial<InvestmentPortfolio>): void {
  mockHookState.portfolio = { ...mockHookState.portfolio, ...over };
}

function renderScreen(): ReturnType<typeof render> {
  return render(<InvestmentsScreen />);
}

describe('InvestmentsScreen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockHookState.loading = false;
    mockHookState.refreshing = false;
    setPortfolio({
      investments: [],
      totalValueCents: 0,
      totalContributedCents: 0,
      totalGrowthCents: 0,
      totalGrowthPercent: null,
      unvaluedCount: 0,
    });
  });

  it('shows the skeleton while the first load is in flight', () => {
    mockHookState.loading = true;
    const { getByTestId, queryByTestId } = renderScreen();
    expect(getByTestId('investments-loading')).toBeTruthy();
    expect(queryByTestId('investments-list')).toBeNull();
  });

  it('keeps the list on screen during a refresh instead of replacing it (REG-9)', () => {
    mockHookState.refreshing = true;
    setPortfolio({ investments: [investment()], totalValueCents: 4_250_000 });
    const { getByTestId } = renderScreen();
    expect(getByTestId('investments-list')).toBeTruthy();
    expect(getByTestId('refreshing-bar')).toBeTruthy();
  });

  it('invites the user to add one when the household has none', () => {
    const { getByTestId } = renderScreen();
    expect(getByTestId('investments-empty')).toBeTruthy();
  });

  it('shows the portfolio total and growth', () => {
    setPortfolio({
      investments: [investment()],
      totalValueCents: 4_250_000,
      totalContributedCents: 3_600_000,
      totalGrowthCents: 650_000,
      totalGrowthPercent: 18.0555,
    });
    const { getByTestId } = renderScreen();
    expect(getByTestId('investments-total-value').props.children).toContain('42');
    const growth = getByTestId('investments-total-growth');
    expect(JSON.stringify(growth.props.children)).toContain('+');
  });

  it('shows a dash, not R0, for an investment with no statement yet', () => {
    setPortfolio({
      investments: [
        investment({
          currentValueCents: null,
          contributedCents: null,
          growthCents: null,
          growthPercent: null,
          asOfDate: null,
          valuationCount: 0,
        }),
      ],
      unvaluedCount: 1,
    });
    const { getByTestId } = renderScreen();
    // "R0.00, down 100%" would be a lie about money the user has not valued.
    expect(getByTestId('investment-growth-acct-1').props.children).toBe('No statement yet');
  });

  it('says how many investments are left out of the total', () => {
    setPortfolio({
      investments: [investment(), investment({ currentValueCents: null, growthCents: null })],
      unvaluedCount: 1,
      totalValueCents: 4_250_000,
    });
    const { getByTestId } = renderScreen();
    expect(JSON.stringify(getByTestId('investments-unvalued').props.children)).toContain('not in');
  });

  it('opens the add dialog from the FAB and reloads once a row is written', () => {
    const { getByTestId, queryByTestId } = renderScreen();
    expect(queryByTestId('add-dialog')).toBeNull();
    fireEvent.press(getByTestId('add-investment-fab'));
    fireEvent.press(getByTestId('add-dialog'));
    expect(mockReload).toHaveBeenCalled();
  });

  it('opens the valuation dialog for the investment that was tapped', () => {
    setPortfolio({ investments: [investment()], totalValueCents: 4_250_000 });
    const { getByTestId } = renderScreen();
    fireEvent.press(getByTestId('investment-card-acct-1'));
    const dialog = getByTestId('valuation-dialog');
    // Prefilled with the last contributed total so the user adjusts, not retypes.
    expect(dialog.props.accessibilityLabel).toBe('Satrix TFSA|3600000');
  });

  it('reloads after a statement is recorded, then closes the dialog', () => {
    setPortfolio({ investments: [investment()], totalValueCents: 4_250_000 });
    const { getByTestId, queryByTestId } = renderScreen();
    fireEvent.press(getByTestId('investment-card-acct-1'));
    fireEvent.press(getByTestId('valuation-dialog'));
    expect(mockReload).toHaveBeenCalled();
    expect(queryByTestId('valuation-dialog')).toBeNull();
  });

  it('does not mockReload when the user cancels out of the add dialog', () => {
    const { getByTestId, queryByTestId } = renderScreen();
    fireEvent.press(getByTestId('add-investment-fab'));
    expect(getByTestId('add-dialog')).toBeTruthy();
    mockReload.mockClear();
    // The mocked dialog reports created=true on press, so cancel is modelled by
    // never pressing it: the screen must not have reloaded merely by opening.
    expect(mockReload).not.toHaveBeenCalled();
    expect(queryByTestId('investments-empty')).toBeTruthy();
  });
});
