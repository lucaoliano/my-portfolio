import { useCallback, useEffect, useRef, useState } from 'react';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '../config/firebase';
import { getQuotesDetailed, getDailyChanges, YahooQuote } from '../services/yahooFinance';
import { FxRates } from '../utils/portfolioAggregator';
import { Transaction } from '../types';

interface QuotesCache {
  userId: string;
  quotes: Record<string, YahooQuote>;
  fxRates: FxRates;
  updatedAt: Date;
}

// Ultime quotazioni in memoria: le schermate che si aprono dalla dashboard
// (es. Salute del portafoglio) partono subito dagli stessi numeri invece che da zero.
let lastQuotes: QuotesCache | null = null;

export interface PortfolioQuotesState {
  quotes: Record<string, YahooQuote>;
  /** Cambi verso l'euro per le valute estere presenti nel portafoglio */
  fxRates: FxRates;
  /** Primo caricamento senza quotazioni in memoria */
  loading: boolean;
  /** Aggiornamento richiesto dall'utente (pull-to-refresh, sync) */
  refreshing: boolean;
  /** Messaggio leggibile se l'ultimo aggiornamento è fallito; le quotazioni precedenti restano */
  error: string | null;
  updatedAt: Date | null;
  /** true = prezzi salvati, mostrati mentre è in corso la sync: non vanno registrati nello storico */
  provisional: boolean;
  refresh: (showRefreshIndicator?: boolean) => Promise<void>;
}

const SCALABLE_QUOTE_TTL_MS = 5 * 60 * 1000;

interface CachedScalableEntry {
  quote: YahooQuote;
  updatedAtMs: number;
}

const readScalableQuotes = async (
  userId: string,
  transactions: Transaction[]
): Promise<{
  quotes: Record<string, YahooQuote>;
  staleSymbols: Set<string>;
  updatedAtMs: Record<string, number>;
}> => {
  const entries: Record<string, CachedScalableEntry> = {};
  const snap = await getDoc(doc(db, 'portfolios', userId, 'settings', 'scalable_quotes'));
  if (!snap.exists()) return { quotes: {}, staleSymbols: new Set(), updatedAtMs: {} };

  const nowMs = Date.now();
  for (const [sym, q] of Object.entries(snap.data())) {
    const item = q as {
      shortName?: string;
      longName?: string;
      regularMarketPrice?: number;
      regularMarketChangePercent?: number;
      regularMarketChange?: number;
      hasDailyChange?: boolean;
      marketTime?: string;
      ytdChangePercent?: number | null;
      isOutdated?: boolean;
      currency?: string;
      updatedAt?: string;
    };
    if (item.regularMarketPrice && item.regularMarketPrice > 0) {
      const hasNativeDaily = item.hasDailyChange === true || typeof item.regularMarketChangePercent === 'number';
      const updatedAtMs = item.updatedAt ? new Date(item.updatedAt).getTime() : 0;
      entries[sym] = {
        updatedAtMs,
        quote: {
          symbol: sym,
          shortName: item.shortName || sym,
          longName: item.longName || sym,
          regularMarketPrice: item.regularMarketPrice,
          regularMarketChangePercent: item.regularMarketChangePercent ?? 0,
          regularMarketChange: item.regularMarketChange ?? 0,
          currency: item.currency || 'EUR',
          source: 'scalable',
          hasDailyChange: hasNativeDaily,
          dailyChangeSource: hasNativeDaily ? 'scalable' : undefined,
          marketTime: item.marketTime,
          ytdChangePercent: item.ytdChangePercent ?? null,
          isOutdated: item.isOutdated === true,
        },
      };
    }
  }

  // Le transazioni possono usare il ticker o l'ISIN: collega le due chiavi
  transactions.forEach(t => {
    if (t.isin && entries[t.isin] && !entries[t.symbol]) {
      entries[t.symbol] = {
        updatedAtMs: entries[t.isin].updatedAtMs,
        quote: {
          ...entries[t.isin].quote,
          symbol: t.symbol,
          shortName: t.name || entries[t.isin].quote.shortName || t.symbol,
        },
      };
    }
    if (t.symbol && entries[t.symbol] && t.isin && !entries[t.isin]) {
      entries[t.isin] = {
        updatedAtMs: entries[t.symbol].updatedAtMs,
        quote: { ...entries[t.symbol].quote, symbol: t.isin },
      };
    }
  });

  const quotes: Record<string, YahooQuote> = {};
  const staleSymbols = new Set<string>();
  const updatedAtMs: Record<string, number> = {};
  for (const [sym, entry] of Object.entries(entries)) {
    quotes[sym] = entry.quote;
    updatedAtMs[sym] = entry.updatedAtMs;
    if (!entry.updatedAtMs || (nowMs - entry.updatedAtMs) >= SCALABLE_QUOTE_TTL_MS) {
      staleSymbols.add(sym);
    }
  }
  return { quotes, staleSymbols, updatedAtMs };
};

// Ignora le posizioni completamente chiuse (quantità 0): non servono quotazioni
const openSymbolsOf = (txs: Transaction[]): Set<string> => {
  const qtyByPosition: Record<string, number> = {};
  txs.forEach(t => {
    const key = `${t.portfolioId || 'default'}::${t.symbol}`;
    const qty = Number(t.quantity) || 0;
    qtyByPosition[key] = (qtyByPosition[key] || 0) + (t.type === 'SELL' ? -qty : qty);
  });
  const openSymbols = new Set<string>();
  txs.forEach(t => {
    const key = `${t.portfolioId || 'default'}::${t.symbol}`;
    if ((qtyByPosition[key] || 0) > 1e-9) {
      openSymbols.add(t.symbol);
    }
  });
  return openSymbols;
};

/** Titoli con una vendita di oggi: anche se chiusi, serve la chiusura di ieri per la variazione della giornata */
const soldTodaySymbols = (txs: Transaction[]): string[] => {
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return txs.filter(t => t.type === 'SELL' && t.date.slice(0, 10) === today).map(t => t.symbol);
};

/**
 * I soli prezzi salvati, senza chiamate di rete. null se non bastano per un totale corretto:
 * manca un titolo aperto, oppure servirebbe un cambio (che non è salvato).
 */
const readSavedQuotes = async (userId: string, txs: Transaction[]) => {
  const { quotes, updatedAtMs } = await readScalableQuotes(userId, txs);
  const open = openSymbolsOf(txs);
  const isEur = (currency?: string) => !currency || currency.toUpperCase() === 'EUR';
  const complete = open.size > 0
    && Array.from(open).every(s => quotes[s] && isEur(quotes[s].currency))
    && txs.every(t => !open.has(t.symbol) || t.source === 'scalable_mcp' || isEur(t.currency));
  if (!complete) return null;

  // L'ora mostrata è quella del prezzo salvato più vecchio tra i titoli aperti
  const times = Array.from(open).map(s => updatedAtMs[s]).filter(ms => ms > 0);
  for (const [sym, q] of Object.entries(quotes)) {
    // Senza ora di mercato la variazione di ieri passerebbe per quella di oggi: vale l'ora del salvataggio
    if (!q.marketTime && updatedAtMs[sym] > 0) {
      quotes[sym] = { ...q, marketTime: new Date(updatedAtMs[sym]).toISOString() };
    }
  }
  return { quotes, updatedAt: times.length > 0 ? new Date(Math.min(...times)) : null };
};

/**
 * Quotazioni del portafoglio: prima i prezzi sincronizzati da Scalable, poi Yahoo Finance
 * per i titoli restanti. Un errore non cancella i prezzi già noti: viene esposto in `error`.
 */
export const usePortfolioQuotes = (
  userId: string | undefined,
  transactions: Transaction[],
  transactionsLoading: boolean,
  deferInitialFetch = false
): PortfolioQuotesState => {
  const cached = lastQuotes && lastQuotes.userId === userId ? lastQuotes : null;
  const [quotes, setQuotes] = useState<Record<string, YahooQuote>>(cached?.quotes ?? {});
  const [fxRates, setFxRates] = useState<FxRates>(cached?.fxRates ?? {});
  const [updatedAt, setUpdatedAt] = useState<Date | null>(cached?.updatedAt ?? null);
  const [loading, setLoading] = useState(!cached);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [provisional, setProvisional] = useState(false);
  // Utente per cui ci sono già quotazioni aggiornate: i prezzi salvati non devono coprirle
  const freshForRef = useRef<string | null>(cached?.userId ?? null);
  const transactionsRef = useRef(transactions);
  const deferRef = useRef(deferInitialFetch);
  const prevDeferRef = useRef(deferInitialFetch);
  const didFetchDuringDeferRef = useRef(false);
  useEffect(() => {
    transactionsRef.current = transactions;
  }, [transactions]);
  useEffect(() => {
    deferRef.current = deferInitialFetch;
  }, [deferInitialFetch]);

  const refresh = useCallback(async (showRefreshIndicator = false) => {
    if (!userId) {
      lastQuotes = null;
      setQuotes({});
      setFxRates({});
      setUpdatedAt(null);
      setError(null);
      setProvisional(false);
      setLoading(false);
      setRefreshing(false);
      return;
    }
    if (deferRef.current) {
      didFetchDuringDeferRef.current = true;
    }
    const txs = transactionsRef.current;
    const openSymbols = new Set([...openSymbolsOf(txs), ...soldTodaySymbols(txs)]);
    const uniqueSymbols = Array.from(openSymbols);

    if (uniqueSymbols.length === 0) {
      setQuotes({});
      setError(null);
      setProvisional(false);
      setLoading(false);
      setRefreshing(false);
      return;
    }

    if (showRefreshIndicator) setRefreshing(true);

    try {
      let scalableQuotes: Record<string, YahooQuote> = {};
      let staleScalableSymbols = new Set<string>();
      if (userId) {
        try {
          const cachedScalable = await readScalableQuotes(userId, txs);
          scalableQuotes = cachedScalable.quotes;
          staleScalableSymbols = cachedScalable.staleSymbols;
        } catch (sqErr) {
          console.warn('Error reading scalable quotes:', sqErr);
        }
      }

      // Valute estere da convertire in euro (le transazioni Scalable sono già in euro)
      const foreignCurrencies = Array.from(new Set(
        txs
          .filter(t => (openSymbols.has(t.symbol) || !t.fxRate) && t.source !== 'scalable_mcp' && t.currency && t.currency.toUpperCase() !== 'EUR')
          .map(t => t.currency!.toUpperCase())
      ));
      const fxSymbols = foreignCurrencies.map(c => `${c}EUR=X`);

      const symbolsToFetch = uniqueSymbols.filter(
        s => !scalableQuotes[s] || showRefreshIndicator || staleScalableSymbols.has(s)
      );
      const scalableSymbolsMissingDaily = uniqueSymbols.filter(
        s => scalableQuotes[s] && !scalableQuotes[s].hasDailyChange && !symbolsToFetch.includes(s)
      );
      const [quotesResult, dailyChanges] = await Promise.all([
        symbolsToFetch.length + fxSymbols.length > 0
          ? getQuotesDetailed([...symbolsToFetch, ...fxSymbols], showRefreshIndicator)
          : Promise.resolve({ quotes: [] as YahooQuote[], yahooFailed: false }),
        // Solo per titoli Scalable privi della variazione giornaliera nativa (performancesByTimeframe)
        getDailyChanges(scalableSymbolsMissingDaily),
      ]);
      const yahooQuotes = quotesResult.quotes;

      const next: Record<string, YahooQuote> = {};
      for (const [sym, q] of Object.entries(scalableQuotes)) {
        if (q.hasDailyChange) {
          next[sym] = q;
          continue;
        }
        const change = dailyChanges[sym];
        if (change) {
          // Percentuale applicata al prezzo Scalable: variazione assoluta per quota
          const pct = change.changePercent;
          const absPerShare = q.regularMarketPrice - q.regularMarketPrice / (1 + pct / 100);
          next[sym] = {
            ...q,
            regularMarketChangePercent: pct,
            regularMarketChange: absPerShare,
            hasDailyChange: true,
            dailyChangeSource: change.source ?? 'yahoo',
            marketTime: change.source === 'scalable' ? (change.marketTime || q.marketTime) : (q.marketTime || change.marketTime),
          };
        } else {
          next[sym] = q;
        }
      }

      const rates: FxRates = {};
      const newlyScalableSymbols: string[] = [];
      yahooQuotes.forEach(q => {
        const fx = /^([A-Z]{3})EUR=X$/.exec(q.symbol);
        if (fx) {
          if (q.regularMarketPrice > 0) rates[fx[1]] = q.regularMarketPrice;
          return;
        }
        const isScalable = q.source === 'scalable';
        const hasNativeScalableDaily =
          isScalable &&
          (q.hasDailyChange === true ||
            (typeof q.regularMarketChangePercent === 'number' &&
              (q.regularMarketChangePercent !== 0 || q.regularMarketChange !== 0)));
        // Aggiorna sempre se arrivato fresco dal server (o se mancava in next)
        if (!next[q.symbol] || showRefreshIndicator || staleScalableSymbols.has(q.symbol)) {
          if (isScalable && !hasNativeScalableDaily) newlyScalableSymbols.push(q.symbol);
          next[q.symbol] = {
            ...q,
            source: isScalable ? 'scalable' : 'yahoo',
            hasDailyChange: isScalable ? hasNativeScalableDaily : typeof q.regularMarketChange === 'number',
            dailyChangeSource: isScalable
              ? (hasNativeScalableDaily ? 'scalable' : undefined)
              : (typeof q.regularMarketChange === 'number' ? 'yahoo' : undefined),
          };
        }
      });

      if (newlyScalableSymbols.length > 0) {
        const extraChanges = await getDailyChanges(newlyScalableSymbols);
        for (const sym of newlyScalableSymbols) {
          const change = extraChanges[sym];
          const q = next[sym];
          if (change && q && q.regularMarketPrice > 0) {
            const pct = change.changePercent;
            next[sym] = {
              ...q,
              regularMarketChangePercent: pct,
              regularMarketChange: q.regularMarketPrice - q.regularMarketPrice / (1 + pct / 100),
              hasDailyChange: true,
              dailyChangeSource: change.source ?? 'yahoo',
              marketTime: change.source === 'scalable' ? (change.marketTime || q.marketTime) : (q.marketTime || change.marketTime),
            };
          }
        }
      }

      // Prezzi in una valuta diversa da quella degli acquisti (es. comprato in euro, quotato in dollari)
      const quoteCurrencies = Array.from(new Set(uniqueSymbols.map(s => (next[s]?.currency || 'EUR').toUpperCase())))
        .filter(c => c !== 'EUR' && !rates[c]);
      if (quoteCurrencies.length > 0) {
        const extra = await getQuotesDetailed(quoteCurrencies.map(c => `${c}EUR=X`)).catch(() => null);
        extra?.quotes.forEach(q => {
          const fx = /^([A-Z]{3})EUR=X$/.exec(q.symbol);
          if (fx && q.regularMarketPrice > 0) rates[fx[1]] = q.regularMarketPrice;
        });
      }

      const yahooFailed = quotesResult.yahooFailed || (symbolsToFetch.length > 0 && yahooQuotes.length === 0 && Object.keys(scalableQuotes).length === 0);
      setQuotes(prev => (yahooFailed ? { ...prev, ...next } : next));
      setFxRates(prev => (yahooFailed ? prev : rates));
      if (yahooFailed) {
        setError('Quotazioni non aggiornate: il servizio prezzi non risponde.');
      } else {
        const now = new Date();
        setError(null);
        setUpdatedAt(now);
        setProvisional(false);
        freshForRef.current = userId;
        if (userId) lastQuotes = { userId, quotes: next, fxRates: rates, updatedAt: now };
      }
    } catch (err) {
      console.error('Errore fetch quotes:', err);
      setError('Quotazioni non aggiornate: controlla la connessione e riprova.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [userId]);

  useEffect(() => {
    const justFinishedDefer = prevDeferRef.current && !deferInitialFetch;
    prevDeferRef.current = deferInitialFetch;

    if (!userId) {
      lastQuotes = null;
      freshForRef.current = null;
      didFetchDuringDeferRef.current = false;
      const clearId = setTimeout(() => {
        setQuotes({});
        setFxRates({});
        setUpdatedAt(null);
        setError(null);
        setProvisional(false);
        setLoading(false);
      }, 0);
      return () => clearTimeout(clearId);
    }
    if (transactionsLoading || deferInitialFetch) return;
    if (justFinishedDefer && didFetchDuringDeferRef.current) {
      didFetchDuringDeferRef.current = false;
      return;
    }
    const timeoutId = setTimeout(() => {
      if (transactions.length > 0) {
        refresh();
      } else {
        setLoading(false);
      }
    }, 0);
    return () => clearTimeout(timeoutId);
  }, [userId, transactions, transactionsLoading, deferInitialFetch, refresh]);

  // Mentre la sync è in corso: subito i prezzi salvati, senza interrogare i servizi prezzi.
  // Se non bastano per tutti i titoli resta lo scheletro, come prima, fino alla fine della sync.
  useEffect(() => {
    if (!userId || !deferInitialFetch || transactionsLoading || freshForRef.current === userId) return;
    let cancelled = false;
    readSavedQuotes(userId, transactions)
      .then(saved => {
        if (cancelled || !saved || freshForRef.current === userId) return;
        setQuotes(saved.quotes);
        setFxRates({});
        setUpdatedAt(saved.updatedAt);
        setProvisional(true);
        setLoading(false);
      })
      .catch(err => console.warn('Error reading scalable quotes:', err));
    return () => { cancelled = true; };
  }, [userId, transactions, transactionsLoading, deferInitialFetch]);

  return { quotes, fxRates, loading, refreshing, error, updatedAt, provisional, refresh };
};
