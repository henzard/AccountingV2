import { useState, useEffect, useCallback, useRef } from 'react';
import { db } from '../../data/local/db';
import { DrizzleInvestmentRepository } from '../../data/repositories/DrizzleInvestmentRepository';
import {
  derivePortfolio,
  type InvestmentPortfolio,
} from '../../domain/investments/InvestmentEntity';
import { useReloadOnSync } from './useReloadOnSync';

export interface UseInvestmentsResult {
  portfolio: InvestmentPortfolio;
  /** First load only — "there is nothing to show yet" (REG-9). */
  loading: boolean;
  /** A reload over data already on screen; the list must stay rendered. */
  refreshing: boolean;
  error: string | null;
  reload: () => Promise<void>;
}

const EMPTY: InvestmentPortfolio = {
  investments: [],
  totalValueCents: 0,
  totalContributedCents: 0,
  totalGrowthCents: 0,
  totalGrowthPercent: null,
  unvaluedCount: 0,
};

export function useInvestments(householdId: string): UseInvestmentsResult {
  const [portfolio, setPortfolio] = useState<InvestmentPortfolio>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loadedOnceRef = useRef(false);

  const reload = useCallback(async () => {
    if (loadedOnceRef.current) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const repo = new DrizzleInvestmentRepository(db);
      // Both halves, then derive. An account's worth is never read off its own
      // row -- it is the newest statement in its valuation series.
      const [accounts, valuations] = await Promise.all([
        repo.findAccounts(householdId),
        repo.findValuations(householdId),
      ]);
      setPortfolio(derivePortfolio(accounts, valuations));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load investments');
    } finally {
      loadedOnceRef.current = true;
      setLoading(false);
      setRefreshing(false);
    }
  }, [householdId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // A statement captured on the partner's phone lands in local SQLite during a
  // sync round; without this the screen shows it only after navigating away.
  useReloadOnSync(reload);

  return { portfolio, loading, refreshing, error, reload };
}
