import { useEffect, useMemo, useRef } from 'react';
import { useTransactions } from './useTransactions';
import { useAssetCategories } from './useAssetCategories';
import { useUserSettings, DEFAULT_PORTFOLIO } from './useUserSettings';
import { useScalableConfig } from './useScalableConfig';
import { useScalableSavingsPlans } from './useScalableSavingsPlans';
import { useScalablePortfolioChart } from './useScalableExtras';
import { usePortfolioQuotes } from './usePortfolioQuotes';
import { fetchScalablePortfolioChart } from '../services/scalableMcp';
import { calculatePortfolioAggregation } from '../utils/portfolioAggregator';
import { calculatePortfolioHealthCheck } from '../utils/portfolioHealthCheck';
import { ScalableInterestPlanId } from '../utils/cashInterest';
import { transactionsOfSyncedDeposit } from '../utils/scalableDeposit';
import { withoutAccountTransfers } from '../utils/accountTransfers';

/**
 * Dati del portafoglio condivisi da dashboard e "Salute del portafoglio":
 * transazioni, quotazioni, aggregazione per gruppi, liquidità Scalable e health check.
 * Se selectedPortfolioId è indicato (diverso da 'all' o null), filtra le transazioni per quel portafoglio.
 */
export const usePortfolioOverview = (
  userId: string | undefined,
  selectedPortfolioId?: string | null,
  options?: {
    deferInitialQuotes?: boolean;
    /** Per i calcoli fiscali: servono anche i movimenti dei depositi Scalable non più sincronizzati */
    allDeposits?: boolean;
  }
) => {
  const { transactions: storedTransactions, loading: txLoading } = useTransactions(userId);
  const { assetCategories } = useAssetCategories(userId);
  const { settings, loading: settingsLoading } = useUserSettings(userId);
  const { config: scalableConfig, loading: scalableConfigLoading } = useScalableConfig(userId);
  const { plans: scalableSavingsPlans } = useScalableSavingsPlans(userId);
  const syncedPortfolioId = options?.allDeposits ? undefined : scalableConfig?.syncedPortfolioId;
  const depositTransactions = useMemo(
    () => transactionsOfSyncedDeposit(storedTransactions, syncedPortfolioId),
    [storedTransactions, syncedPortfolioId]
  );
  const transactions = useMemo(() => withoutAccountTransfers(depositTransactions), [depositTransactions]);
  // Finché la configurazione non c'è non si sa quale deposito mostrare: niente totali provvisori sbagliati
  const transactionsPending = txLoading || scalableConfigLoading;
  const quotesState = usePortfolioQuotes(
    userId,
    transactions,
    transactionsPending,
    options?.deferInitialQuotes ?? false
  );

  const portfolios = useMemo(() => settings?.portfolios || [DEFAULT_PORTFOLIO], [settings?.portfolios]);
  const isFiltered = Boolean(selectedPortfolioId && selectedPortfolioId !== 'all');

  const filteredTransactions = useMemo(() => {
    if (!isFiltered) return transactions;
    return transactions.filter(tx => (tx.portfolioId || 'default') === selectedPortfolioId);
  }, [transactions, selectedPortfolioId, isFiltered]);

  const aggregation = useMemo(
    () => calculatePortfolioAggregation(
      filteredTransactions,
      quotesState.quotes,
      assetCategories,
      settings,
      quotesState.fxRates,
      { selectedPortfolioId }
    ),
    [filteredTransactions, quotesState.quotes, assetCategories, settings, quotesState.fxRates, selectedPortfolioId]
  );

  const isScalableConnected = !!scalableConfig?.enabled && scalableConfig?.status === 'connected';
  // Dati salvati da mostrare anche a sessione scaduta; isScalableConnected serve per chiamare Scalable
  const hasScalableData = !!scalableConfig?.enabled && scalableConfig.status !== 'disconnected';
  const isScalablePortfolio = !isFiltered || selectedPortfolioId === 'default' || selectedPortfolioId === settings?.defaultPortfolioId;
  const scalableCash = (hasScalableData && isScalablePortfolio) ? (scalableConfig?.cashBalance || 0) : 0;
  // undefined = tasso mai impostato dall'utente: la UI non deve mostrarne uno inventato
  const configuredInterestRate = scalableConfig?.interestRate;
  const includeCashInTotal = scalableConfig?.includeCashInTotal ?? false;
  const scalableChartDoc = useScalablePortfolioChart(userId);
  const lastChartFetchRef = useRef<{ userId?: string; at: number }>({ at: 0 });

  // Un titolo per simbolo, calcolato su tutte le transazioni filtrate
  const allAssets = aggregation.globalAssets;

  const hasNonScalableOpen = useMemo(() => {
    const openSymbols = new Set(allAssets.map(a => a.symbol));
    return filteredTransactions.some(t => openSymbols.has(t.symbol) && t.source !== 'scalable_mcp');
  }, [allAssets, filteredTransactions]);

  // I totali ufficiali sono dell'intero deposito: non valgono se una sua parte è in un altro portafoglio
  const depositIsSplit = useMemo(
    () => isFiltered && transactions.some(t => t.source === 'scalable_mcp' && (t.portfolioId || 'default') !== selectedPortfolioId),
    [isFiltered, transactions, selectedPortfolioId]
  );

  const useNativeScalableTotals = Boolean(
    isScalableConnected &&
    isScalablePortfolio &&
    allAssets.length > 0 &&
    !hasNonScalableOpen &&
    !depositIsSplit &&
    scalableChartDoc?.series &&
    scalableChartDoc.series.length > 0 &&
    (!scalableConfig?.selectedPortfolioId || !scalableChartDoc.portfolioId || scalableChartDoc.portfolioId === scalableConfig.selectedPortfolioId)
  );

  // Se i prezzi si aggiornano dopo >5 min senza sync completo, rinfresca anche la serie ufficiale del deposito Scalable
  useEffect(() => {
    if (!userId || !isScalableConnected || !isScalablePortfolio || hasNonScalableOpen || options?.deferInitialQuotes) return;
    const updatedMs = scalableChartDoc?.updatedAt ? new Date(scalableChartDoc.updatedAt).getTime() : 0;
    const now = Date.now();
    const stale = !updatedMs || (now - updatedMs) >= 5 * 60 * 1000;
    const cooledDown = lastChartFetchRef.current.userId !== userId || (now - lastChartFetchRef.current.at) >= 5 * 60 * 1000;
    if (stale && cooledDown) {
      lastChartFetchRef.current = { userId, at: now };
      fetchScalablePortfolioChart().catch(() => {});
    }
  }, [userId, isScalableConnected, isScalablePortfolio, hasNonScalableOpen, scalableChartDoc?.updatedAt, quotesState.updatedAt, options?.deferInitialQuotes]);

  const healthCheck = useMemo(
    () => calculatePortfolioHealthCheck(
      allAssets,
      scalableCash,
      (scalableConfig?.interestPlan as ScalableInterestPlanId) || 'prime',
      configuredInterestRate ?? null,
      scalableSavingsPlans,
      {
        scalableConnected: hasScalableData && isScalablePortfolio,
        includeCashInWeights: includeCashInTotal,
        incompleteAssets: aggregation.fxMissingSymbols.length + aggregation.missingPriceSymbols.length,
      }
    ),
    [aggregation.fxMissingSymbols.length, aggregation.missingPriceSymbols.length, allAssets, scalableCash, scalableConfig?.interestPlan, configuredInterestRate, scalableSavingsPlans, hasScalableData, isScalablePortfolio, includeCashInTotal]
  );

  const isInitialLoading =
    scalableConfigLoading ||
    ((txLoading || settingsLoading || quotesState.loading) &&
      (transactions.length === 0 || Object.keys(quotesState.quotes).length === 0));

  return {
    allTransactions: transactions,
    /** Con anche i passaggi di conto: serve solo a leggere i giorni di storico salvati quando venivano contati */
    depositTransactions,
    transactions: filteredTransactions,
    settings,
    portfolios,
    scalableConfig,
    scalableConfigLoading,
    isScalableConnected,
    hasScalableData,
    scalableCash,
    configuredInterestRate,
    includeCashInTotal,
    quotesState,
    aggregation,
    allAssets,
    scalablePortfolioSeries: scalableChartDoc?.series ?? null,
    useNativeScalableTotals,
    healthCheck,
    isInitialLoading,
  };
};
