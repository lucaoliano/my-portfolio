import { Transaction, GroupedPortfolio, UserSettings, AggregatedAsset, Coverage, Portfolio } from '../types';
import { YahooQuote } from '../services/yahooFinance';
import { calculateTransactionsXIRR } from './xirr';
import { getPortfolioGroups } from './portfolioManager';

export interface PositionSummary {
  totalQuantity: number;
  /** Costo della posizione aperta (costo medio ponderato × quantità), nella valuta delle transazioni */
  totalInvested: number;
  averagePrice: number;
  /** Costo in euro della posizione aperta, se tutti gli acquisti in valuta hanno il cambio del giorno; altrimenti null */
  totalInvestedEur: number | null;
}

/** Ordine di calcolo della posizione: per giorno e, nello stesso giorno, prima gli acquisti */
export const sortForPosition = (transactions: Transaction[]): Transaction[] =>
  [...transactions].sort((a, b) => {
    const byDate = a.date.slice(0, 10).localeCompare(b.date.slice(0, 10));
    if (byDate !== 0) return byDate;
    if ((a.type || 'BUY') === 'BUY' && b.type === 'SELL') return -1;
    if (a.type === 'SELL' && (b.type || 'BUY') === 'BUY') return 1;
    return a.date.localeCompare(b.date);
  });

/**
 * Posizione aperta con il **costo medio ponderato** (come Scalable e come il calcolo fiscale italiano):
 * una vendita riduce quantità e costo in proporzione, senza cambiare il prezzo medio.
 */
export const calculatePosition = (transactions: Transaction[]): PositionSummary => {
  const sortedTx = sortForPosition(transactions);

  let quantity = 0;
  let cost = 0;
  let costEur: number | null = 0;

  sortedTx.forEach(tx => {
    const qty = Number(tx.quantity) || 0;
    const price = Number(tx.purchasePrice) || 0;
    if (qty <= 0) return;
    const isForeign = !!tx.currency && tx.currency.toUpperCase() !== 'EUR';
    if ((tx.type || 'BUY') === 'BUY') {
      quantity += qty;
      cost += qty * price;
      if (costEur !== null) {
        if (!isForeign) costEur += qty * price;
        else if (tx.fxRate && tx.fxRate > 0) costEur += qty * price * tx.fxRate;
        else costEur = null;
      }
    } else if (quantity > 0) {
      const sold = Math.min(qty, quantity);
      const share = sold / quantity;
      cost -= cost * share;
      if (costEur !== null) costEur -= costEur * share;
      quantity -= sold;
    }
  });

  if (quantity <= 1e-9) return { totalQuantity: 0, totalInvested: 0, averagePrice: 0, totalInvestedEur: costEur === null ? null : 0 };
  const cleanQuantity = Math.round(quantity * 1e8) / 1e8;
  return { totalQuantity: cleanQuantity, totalInvested: cost, averagePrice: cost / cleanQuantity, totalInvestedEur: costEur };
};

/** @deprecated nome storico: il calcolo è a costo medio ponderato, non FIFO */
export const calculateFifo = calculatePosition;

/** Le quotazioni Scalable non hanno la variazione giornaliera: uno 0 lì non è un dato reale. */
const isDailyChangeReliable = (quote: YahooQuote | undefined): boolean =>
  !!quote && quote.hasDailyChange === true;

/** Giorno di borsa a cui si riferisce la quotazione; senza ora di mercato, oggi */
const quoteDay = (marketTime?: string): string => {
  const parsed = marketTime ? new Date(marketTime) : new Date();
  const d = isNaN(parsed.getTime()) ? new Date() : parsed;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/**
 * Variazione della posizione nel giorno della quotazione. Le quote già possedute partono dalla chiusura precedente,
 * quelle comprate in giornata dal prezzo pagato, quelle vendute si fermano al prezzo di vendita.
 */
export const positionDailyChange = (
  transactions: Transaction[],
  quote: Pick<YahooQuote, 'regularMarketPrice' | 'regularMarketChange' | 'regularMarketChangePercent' | 'marketTime'>
): { change: number; percent: number; base: number } => {
  const day = quoteDay(quote.marketTime);
  const dayOf = (t: Transaction) => t.date.slice(0, 10);
  const price = quote.regularMarketPrice;
  const perShare = quote.regularMarketChange || 0;
  const closing = calculatePosition(transactions.filter(t => dayOf(t) <= day)).totalQuantity;
  const flows = transactions.filter(t => dayOf(t) === day);
  if (flows.length === 0) {
    const change = closing * perShare;
    return { change, percent: quote.regularMarketChangePercent || 0, base: closing * price - change };
  }
  const opening = calculatePosition(transactions.filter(t => dayOf(t) < day)).totalQuantity;
  const amount = (type: 'BUY' | 'SELL') => flows
    .filter(t => (t.type || 'BUY') === type)
    .reduce((sum, t) => sum + (Number(t.quantity) || 0) * (Number(t.purchasePrice) || 0), 0);
  const base = opening * (price - perShare) + amount('BUY');
  const change = closing * price + amount('SELL') - base;
  return { change, percent: base > 0 ? (change / base) * 100 : 0, base };
};

/** Tassi di conversione verso l'euro: 1 unità di valuta = rate EUR. */
export type FxRates = Record<string, number>;

const BASE_CURRENCY = 'EUR';

const emptyGroup = (groupName: string): GroupedPortfolio => ({
  groupName,
  totalInvested: 0,
  currentTotalValue: 0,
  profitOrLoss: 0,
  profitOrLossPercent: 0,
  dailyChange: 0,
  dailyChangePercent: 0,
  assets: [],
  dailyCoverage: { withData: 0, total: 0 },
  missingPriceCount: 0,
  fxMissingCount: 0,
  dailyEstimated: false,
});

/** Valuta della posizione: le transazioni Scalable sono sempre in euro. */
const resolveCurrency = (txList: Transaction[], quote: YahooQuote | undefined): string =>
  txList.some(t => t.source === 'scalable_mcp')
    ? BASE_CURRENCY
    : (txList.find(t => t.currency)?.currency || quote?.currency || BASE_CURRENCY).toUpperCase();

const rateFor = (currency: string, fxRates: FxRates): number | null =>
  currency === BASE_CURRENCY ? 1 : (fxRates[currency] ?? null);

/** true se ogni transazione è nella valuta della posizione e ha il cambio del suo giorno */
const hasTradeDayRates = (txs: Transaction[], currency: string): boolean =>
  txs.every(t => t.currency?.toUpperCase() === currency && !!t.fxRate && t.fxRate > 0);

/**
 * Transazioni in euro per l'XIRR di insiemi con valute miste: al cambio del giorno di ciascuna, così l'effetto
 * cambio conta; se ne manca uno, quello attuale su tutte. null = nessun cambio disponibile.
 */
const toBaseCurrency = (txs: Transaction[], currency: string, rate: number | null): Transaction[] | null => {
  if (currency === BASE_CURRENCY) return txs;
  const tradeDay = hasTradeDayRates(txs, currency);
  if (!tradeDay && rate === null) return null;
  return txs.map(t => ({ ...t, purchasePrice: (Number(t.purchasePrice) || 0) * (tradeDay ? t.fxRate! : rate!) }));
};

/**
 * Quotazione espressa in un'altra valuta: un titolo comprato in euro può avere il prezzo in dollari.
 * null = manca il cambio, quindi il prezzo non è utilizzabile.
 */
export const quoteInCurrency = <T extends { currency: string; regularMarketPrice: number; regularMarketChange: number }>(
  quote: T,
  currency: string,
  fxRates: FxRates
): T | null => {
  const from = (quote.currency || currency).toUpperCase();
  const to = currency.toUpperCase();
  if (from === to) return quote;
  const fromRate = rateFor(from, fxRates);
  const toRate = rateFor(to, fxRates);
  if (!fromRate || !toRate) return null;
  const k = fromRate / toRate;
  return { ...quote, currency: to, regularMarketPrice: quote.regularMarketPrice * k, regularMarketChange: (quote.regularMarketChange || 0) * k };
};

interface PositionValuation {
  asset: AggregatedAsset;
  /** null = cambio non disponibile: la posizione resta fuori dai totali in euro */
  rate: number | null;
  /** Valore su cui si misura la variazione di oggi; senza variazione, il valore attuale */
  dailyBase: number;
  /** Costo in euro: al cambio degli acquisti se noto, altrimenti a quello attuale; null senza cambio */
  costInBase: number | null;
  /** Transazioni in euro per l'XIRR; null senza cambio */
  flowsInBase: Transaction[] | null;
}

const valuePosition = (
  symbol: string,
  txList: Transaction[],
  quotes: Record<string, YahooQuote>,
  assetCategories: Record<string, string>,
  fxRates: FxRates,
  portfolioId?: string,
  portfolioName?: string
): PositionValuation => {
  const { totalQuantity, totalInvested, averagePrice, totalInvestedEur } = calculatePosition(txList);
  const isin = txList.find(t => t.isin)?.isin;
  const rawQuote = quotes[symbol] || (isin ? quotes[isin] : undefined);
  const latestNamedTx = [...txList].reverse().find(t => t.name);
  const currency = resolveCurrency(txList, rawQuote);
  const quote = rawQuote ? quoteInCurrency(rawQuote, currency, fxRates) ?? undefined : undefined;
  const rate = rateFor(currency, fxRates);

  const hasPrice = !!quote?.regularMarketPrice && quote.regularMarketPrice > 0;
  const hasDailyChange = hasPrice && isDailyChangeReliable(quote);
  // Senza quotazione il titolo resta valutato al costo, ma viene segnalato (hasPrice = false):
  // mai un prezzo inventato mostrato come reale.
  const currentPrice = hasPrice ? quote!.regularMarketPrice : averagePrice;
  const currentTotalValue = totalQuantity * currentPrice;
  const profitOrLoss = currentTotalValue - totalInvested;

  const daily = hasDailyChange ? positionDailyChange(txList, quote!) : null;

  const xirr = calculateTransactionsXIRR(txList, currentTotalValue);

  // Senza prezzo la posizione vale il suo costo: anche in euro, senza un finto effetto cambio
  const useTradeDayCost = currency !== BASE_CURRENCY && hasPrice && totalInvestedEur !== null
    && hasTradeDayRates(txList.filter(t => (t.type || 'BUY') === 'BUY'), currency);

  return {
    rate,
    costInBase: useTradeDayCost ? totalInvestedEur : rate !== null ? totalInvested * rate : null,
    flowsInBase: toBaseCurrency(txList, currency, rate),
    dailyBase: daily ? daily.base : currentTotalValue,
    asset: {
      symbol,
      name: latestNamedTx?.name || rawQuote?.longName || rawQuote?.shortName || symbol,
      totalQuantity,
      averagePrice,
      totalInvested,
      currentPrice,
      currentTotalValue,
      profitOrLoss,
      profitOrLossPercent: totalInvested > 0 ? (profitOrLoss / totalInvested) * 100 : 0,
      dailyChange: daily?.change ?? 0,
      dailyChangePercent: daily?.percent ?? 0,
      currency,
      category: assetCategories[symbol] || (isin ? assetCategories[isin] : undefined) || 'Altro',
      annualizedReturn: xirr.annualizedPercent,
      isAnnualizedExtrapolated: xirr.isExtrapolated,
      hasPrice,
      hasDailyChange,
      dailyChangeEstimated: hasDailyChange && quote?.source === 'scalable' && quote?.dailyChangeSource === 'yahoo',
      marketTime: quote?.marketTime,
      portfolioId,
      portfolioName,
      valueInBase: rate !== null ? currentTotalValue * rate : null,
      ...fxBreakdown(currency, rate, hasPrice, totalQuantity, currentPrice, averagePrice, totalInvestedEur),
    },
  };
};

/**
 * Titoli in valuta estera: guadagno in euro diviso tra effetto prezzo ed effetto cambio.
 * Serve il cambio del giorno di ogni acquisto; senza, non si inventa nulla (null).
 */
const fxBreakdown = (
  currency: string,
  rate: number | null,
  hasPrice: boolean,
  quantity: number,
  price: number,
  averagePrice: number,
  costEur: number | null
): { profitOrLossEur?: number | null; fxEffectEur?: number | null } => {
  if (currency === BASE_CURRENCY) return {};
  if (rate === null || !hasPrice || costEur === null || quantity <= 0 || averagePrice <= 0) {
    return { profitOrLossEur: null, fxEffectEur: null };
  }
  const avgFx = costEur / (quantity * averagePrice);
  return {
    profitOrLossEur: quantity * price * rate - costEur,
    fxEffectEur: quantity * price * (rate - avgFx),
  };
};

export const calculatePortfolioAggregation = (
  transactions: Transaction[],
  quotes: Record<string, YahooQuote>,
  assetCategories: Record<string, string>,
  settings: UserSettings | null,
  fxRates: FxRates = {},
  options?: { selectedPortfolioId?: string | null }
): {
  groupedData: GroupedPortfolio[];
  globalTotalValue: number;
  globalInvested: number;
  globalDailyChange: number;
  globalPL: number;
  globalPLPercent: number;
  globalDailyChangePercent: number;
  globalAnnualizedReturn: number | null;
  globalIsAnnualizedExtrapolated: boolean;
  /** Simboli senza quotazione, valutati al prezzo medio di carico */
  missingPriceSymbols: string[];
  /** Simboli in valuta estera senza cambio disponibile: esclusi dai totali in euro */
  fxMissingSymbols: string[];
  globalDailyCoverage: Coverage;
  /** Un titolo per simbolo/portafoglio, valori in euro */
  globalAssets: AggregatedAsset[];
  /** Almeno un rendimento annuo mostrato (globale, gruppo o titolo) è una stima su meno di un anno */
  hasExtrapolatedAnnualized: boolean;
  /** La variazione di oggi include stime (percentuale Yahoo applicata al prezzo Scalable) */
  globalDailyEstimated: boolean;
  /** Ora di mercato più recente tra le quotazioni con variazione giornaliera */
  latestMarketTime: string | null;
  /** Ora di mercato più vecchia: se è di un altro giorno, alcune borse non hanno ancora un prezzo di oggi */
  oldestMarketTime: string | null;
} => {
  const portfoliosList = settings?.portfolios || [];
  const portMap = new Map<string, Portfolio>();
  portfoliosList.forEach(p => portMap.set(p.id, p));

  const getPortfolioName = (id?: string) => {
    const key = id || 'default';
    const found = portMap.get(key);
    if (found?.name) return found.name;
    return key === 'default' ? 'Principale' : key;
  };

  const groupsMap: Record<string, GroupedPortfolio> = {};
  const selectedPortfolioId = options?.selectedPortfolioId;
  const isSinglePortfolio = Boolean(selectedPortfolioId && selectedPortfolioId !== 'all');

  if (isSinglePortfolio) {
    const activePort = portMap.get(selectedPortfolioId!);
    const pGroups = getPortfolioGroups(activePort, settings?.groups);
    pGroups.forEach(g => {
      groupsMap[g] = emptyGroup(g);
    });
  } else {
    if (portfoliosList.length > 0) {
      portfoliosList.forEach(p => {
        getPortfolioGroups(p, settings?.groups).forEach(g => {
          if (!groupsMap[g]) groupsMap[g] = emptyGroup(g);
        });
      });
    } else {
      (settings?.groups || ['Generale']).forEach(g => {
        if (!groupsMap[g]) groupsMap[g] = emptyGroup(g);
      });
    }
  }

  // groupTxs[groupName][posKey] = { symbol, portfolioId, txs }
  const groupTxs: Record<string, Record<string, { symbol: string; portfolioId: string; txs: Transaction[] }>> = {};
  const globalTxs: Record<string, { symbol: string; portfolioId: string; txs: Transaction[] }> = {};

  transactions.forEach(tx => {
    const txPortId = tx.portfolioId || 'default';
    const txGroups = tx.groups || (tx.group ? [tx.group] : ['Generale']);
    const posKey = `${tx.symbol}__${txPortId}`;

    txGroups.forEach(gName => {
      if (!groupsMap[gName]) groupsMap[gName] = emptyGroup(gName);
      groupTxs[gName] = groupTxs[gName] || {};
      if (!groupTxs[gName][posKey]) {
        groupTxs[gName][posKey] = { symbol: tx.symbol, portfolioId: txPortId, txs: [] };
      }
      groupTxs[gName][posKey].txs.push(tx);
    });

    if (!globalTxs[posKey]) {
      globalTxs[posKey] = { symbol: tx.symbol, portfolioId: txPortId, txs: [] };
    }
    globalTxs[posKey].txs.push(tx);
  });

  let hasExtrapolatedAnnualized = false;

  // Gruppi: i valori dei titoli restano nella loro valuta, i totali del gruppo sono in euro
  Object.values(groupsMap).forEach(g => {
    const groupAssetsMap = groupTxs[g.groupName] || {};
    const groupXirrTxs: Transaction[] = [];
    let groupDailyBase = 0;

    Object.values(groupAssetsMap).forEach(({ symbol, portfolioId, txs: txList }) => {
      const portName = getPortfolioName(portfolioId);
      const { asset, rate, dailyBase, costInBase, flowsInBase } = valuePosition(symbol, txList, quotes, assetCategories, fxRates, portfolioId, portName);
      // Posizioni chiuse (tutto venduto): fuori dall'elenco, ma il loro risultato conta nel rendimento annuo
      if (asset.totalQuantity <= 0) {
        if (flowsInBase) groupXirrTxs.push(...flowsInBase);
        // Venduta oggi: il movimento fino al prezzo di vendita fa parte della giornata
        if (rate !== null && asset.hasDailyChange && dailyBase > 0) {
          g.dailyChange += asset.dailyChange * rate;
          groupDailyBase += dailyBase * rate;
        }
        return;
      }
      g.assets.push(asset);
      if (asset.isAnnualizedExtrapolated && asset.annualizedReturn !== null) hasExtrapolatedAnnualized = true;

      g.dailyCoverage.total += 1;
      // Escluso per cambio prevale su "valutato al costo": il titolo non è nei totali, quindi non è valutato affatto
      if (rate === null) {
        g.fxMissingCount += 1;
        return;
      }
      if (!asset.hasPrice) g.missingPriceCount += 1;
      if (asset.hasDailyChange && asset.dailyChangeEstimated) g.dailyEstimated = true;
      if (asset.hasDailyChange) g.dailyCoverage.withData += 1;
      g.totalInvested += costInBase!;
      g.currentTotalValue += asset.currentTotalValue * rate;
      g.dailyChange += asset.dailyChange * rate;
      groupDailyBase += dailyBase * rate;
      groupXirrTxs.push(...flowsInBase!);
    });

    g.profitOrLoss = g.currentTotalValue - g.totalInvested;
    g.profitOrLossPercent = g.totalInvested > 0 ? (g.profitOrLoss / g.totalInvested) * 100 : 0;
    g.dailyChangePercent = groupDailyBase > 0 ? (g.dailyChange / groupDailyBase) * 100 : 0;

    const groupXirr = calculateTransactionsXIRR(groupXirrTxs, g.currentTotalValue);
    g.annualizedReturn = groupXirr.annualizedPercent;
    g.isAnnualizedExtrapolated = groupXirr.isExtrapolated;
    if (groupXirr.isExtrapolated && groupXirr.annualizedPercent !== null) hasExtrapolatedAnnualized = true;

    g.assets.sort((a, b) => a.name.localeCompare(b.name));
  });

  // Filtriamo i gruppi vuoti per evitare card con 0 titoli e 0€
  const groupedData = Object.values(groupsMap)
    .filter(g => g.assets.length > 0)
    .sort((a, b) => a.groupName.localeCompare(b.groupName));

  // Totali globali in euro
  let globalInvested = 0;
  let globalTotalValue = 0;
  let globalDailyChange = 0;
  let globalDailyBase = 0;
  const missingPriceSymbols: string[] = [];
  const fxMissingSymbols: string[] = [];
  const globalAssets: AggregatedAsset[] = [];
  const globalDailyCoverage: Coverage = { withData: 0, total: 0 };
  const globalXirrTxs: Transaction[] = [];
  let globalDailyEstimated = false;

  Object.values(globalTxs).forEach(({ symbol, portfolioId, txs: txList }) => {
    const portName = getPortfolioName(portfolioId);
    const { asset, rate, dailyBase, costInBase, flowsInBase } = valuePosition(symbol, txList, quotes, assetCategories, fxRates, portfolioId, portName);
    if (asset.totalQuantity <= 0) {
      if (flowsInBase) globalXirrTxs.push(...flowsInBase);
      if (rate !== null && asset.hasDailyChange && dailyBase > 0) {
        globalDailyChange += asset.dailyChange * rate;
        globalDailyBase += dailyBase * rate;
      }
      return;
    }

    globalDailyCoverage.total += 1;
    if (rate === null) {
      if (!fxMissingSymbols.includes(symbol)) fxMissingSymbols.push(symbol);
      return;
    }
    if (!asset.hasPrice && !missingPriceSymbols.includes(symbol)) missingPriceSymbols.push(symbol);
    if (asset.hasDailyChange && asset.dailyChangeEstimated) globalDailyEstimated = true;
    if (asset.hasDailyChange) globalDailyCoverage.withData += 1;

    const cost = costInBase!;
    globalInvested += cost;
    globalTotalValue += asset.currentTotalValue * rate;
    globalDailyChange += asset.dailyChange * rate;
    globalDailyBase += dailyBase * rate;
    globalXirrTxs.push(...flowsInBase!);

    // Per l'analisi di salute servono valori confrontabili: tutto in euro
    globalAssets.push({
      ...asset,
      averagePrice: cost / asset.totalQuantity,
      totalInvested: cost,
      currentPrice: asset.currentPrice * rate,
      currentTotalValue: asset.currentTotalValue * rate,
      profitOrLoss: asset.currentTotalValue * rate - cost,
      profitOrLossPercent: cost > 0 ? ((asset.currentTotalValue * rate - cost) / cost) * 100 : 0,
      dailyChange: asset.dailyChange * rate,
      currency: BASE_CURRENCY,
    });
  });

  const globalPL = globalTotalValue - globalInvested;
  const globalPLPercent = globalInvested > 0 ? (globalPL / globalInvested) * 100 : 0;
  const globalDailyChangePercent = globalDailyBase > 0 ? (globalDailyChange / globalDailyBase) * 100 : 0;

  const globalXirr = calculateTransactionsXIRR(globalXirrTxs, globalTotalValue);
  if (globalXirr.isExtrapolated && globalXirr.annualizedPercent !== null) hasExtrapolatedAnnualized = true;

  return {
    groupedData,
    globalTotalValue,
    globalInvested,
    globalDailyChange,
    globalPL,
    globalPLPercent,
    globalDailyChangePercent,
    globalAnnualizedReturn: globalXirr.annualizedPercent,
    globalIsAnnualizedExtrapolated: globalXirr.isExtrapolated,
    missingPriceSymbols,
    fxMissingSymbols,
    globalDailyCoverage,
    globalAssets,
    hasExtrapolatedAnnualized,
    globalDailyEstimated,
    latestMarketTime: globalAssets.reduce<string | null>(
      (latest, a) => (a.hasDailyChange && a.marketTime && (!latest || a.marketTime > latest) ? a.marketTime : latest),
      null
    ),
    oldestMarketTime: globalAssets.reduce<string | null>(
      (oldest, a) => (a.hasDailyChange && a.marketTime && (!oldest || a.marketTime < oldest) ? a.marketTime : oldest),
      null
    ),
  };
};
