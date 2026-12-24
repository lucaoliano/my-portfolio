import { httpsCallable } from 'firebase/functions';
import { functions } from '../config/firebase';

export interface YahooQuote {
  symbol: string;
  shortName: string;
  longName: string;
  regularMarketPrice: number;
  regularMarketChangePercent: number;
  regularMarketChange: number;
  currency: string;
  /** Da dove arriva il prezzo. */
  source?: 'scalable' | 'yahoo';
  hasDailyChange?: boolean;
  /** Da dove arriva la variazione giornaliera (es. 'yahoo' se stimata per un titolo Scalable senza ONE_DAY) */
  dailyChangeSource?: 'scalable' | 'yahoo';
  /** Ora dell'ultimo prezzo di mercato, se nota */
  marketTime?: string;
  /** Rendimento del titolo da inizio anno, in percentuale (solo Scalable) */
  ytdChangePercent?: number | null;
  /** true = Scalable segnala che il prezzo non è aggiornato */
  isOutdated?: boolean;
}

export interface DailyChange {
  changePercent: number;
  yahooSymbol: string;
  marketTime?: string;
  source?: 'scalable' | 'yahoo';
}

/**
 * Variazione percentuale di oggi per ISIN o ticker (Yahoo Finance via Cloud Function).
 * Serve per i titoli quotati da Scalable, che non la forniscono. In caso di errore restituisce {}.
 */
export const getDailyChanges = async (symbols: string[]): Promise<Record<string, DailyChange>> => {
  if (!symbols || symbols.length === 0) return {};
  try {
    const fn = httpsCallable<{ symbols: string[] }, { changes: Record<string, DailyChange> }>(functions, 'getDailyChanges');
    const result = await fn({ symbols });
    return result.data.changes || {};
  } catch (error) {
    console.warn('Daily changes not available:', error);
    return {};
  }
};

export interface YahooSearchResult {
  symbol: string;
  shortname: string;
  longname: string;
  exchange: string;
  quoteType: string;
  isin?: string;
}

export interface QuotesResponse {
  quotes: YahooQuote[];
  yahooFailed: boolean;
}

/**
 * Fetch quotes for multiple symbols using Firebase Cloud Functions, preserving service failure state.
 */
export const getQuotesDetailed = async (
  symbols: string[],
  forceRefresh = false
): Promise<QuotesResponse> => {
  if (!symbols || symbols.length === 0) return { quotes: [], yahooFailed: false };

  const getQuotesFn = httpsCallable(functions, 'getQuotes');
  const result = await getQuotesFn({ symbols, forceRefresh });
  const data = result.data as { quotes?: YahooQuote[]; yahooFailed?: boolean } | null;
  const quotes = data?.quotes || [];
  const yahooFailed = typeof data?.yahooFailed === 'boolean' ? data.yahooFailed : false;
  return { quotes, yahooFailed };
};

/**
 * Fetch quotes for multiple symbols using Firebase Cloud Functions
 */
export const getQuotes = async (symbols: string[]): Promise<YahooQuote[]> => {
  try {
    const res = await getQuotesDetailed(symbols);
    return res.quotes;
  } catch (error) {
    console.error("Error fetching quotes:", error);
    return [];
  }
};

/**
 * Cerca un titolo per nome, ticker o ISIN (Yahoo Finance via Cloud Function).
 * Un errore di rete o del servizio viene rilanciato, così la schermata non lo scambia per "nessun risultato".
 */
export const searchSymbol = async (query: string): Promise<YahooSearchResult[]> => {
  if (!query) return [];
  const searchSymbolFn = httpsCallable(functions, 'searchSymbol');
  const result = await searchSymbolFn({ query });
  const data = result.data as { results?: YahooSearchResult[] } | null;
  return data?.results || [];
};

export interface HistoricalQuote {
  price: number;
  /** Valuta di quotazione (es. "USD"); null se Yahoo non la riporta */
  currency: string | null;
  /** Giorno di borsa da cui viene la chiusura (può precedere la data scelta: weekend, festivi) */
  priceDate: string | null;
  /** Euro per 1 unità della valuta, alla stessa data */
  fxRateToEur: number | null;
}

/**
 * Prezzo di chiusura di un titolo a una data, con valuta e cambio in euro.
 * null = nessun prezzo per quella data; un errore di rete viene rilanciato, così la schermata può dirlo.
 */
export const getHistoricalQuote = async (symbol: string, date: string): Promise<HistoricalQuote | null> => {
  if (!symbol || !date) return null;
  const getHistoricalPriceFn = httpsCallable(functions, 'getHistoricalPrice');
  const result = await getHistoricalPriceFn({ symbol, date });
  const data = result.data as Partial<HistoricalQuote> & { price: number | null };
  if (!data || typeof data.price !== 'number' || data.price <= 0) return null;
  return {
    price: data.price,
    currency: data.currency ?? null,
    priceDate: data.priceDate ?? null,
    fxRateToEur: typeof data.fxRateToEur === 'number' && data.fxRateToEur > 0 ? data.fxRateToEur : null,
  };
};

export interface WeeklySeries {
  currency: string | null;
  source?: 'scalable' | 'yahoo';
  points: { date: string; close: number }[];
}

export type CandleRangeKey = '1G' | '1S' | '1M' | 'YTD' | '1A' | 'MAX';
export type ScalableQuoteSource = 'CONSOLIDATED' | 'MUNC' | 'SEIX' | 'XVES';

export interface CandlePoint {
  time: string;
  endTime: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface CandlesticksSeries {
  source: 'scalable' | 'yahoo' | null;
  quoteSource: ScalableQuoteSource | null;
  currency: string | null;
  candles: CandlePoint[];
}

/** Chiusure settimanali dal giorno indicato (ticker, ISIN o cambi "USDEUR=X"). */
export const getWeeklyCloses = async (symbols: string[], from: string, interval: '1d' | '1wk' = '1wk'): Promise<Record<string, WeeklySeries>> => {
  const fn = httpsCallable(functions, 'getWeeklyCloses');
  const res = await fn({ symbols, from, interval });
  return ((res.data as { series?: Record<string, WeeklySeries> })?.series) ?? {};
};

/** Candele OHLC da Scalable (preferito per ISIN) con fallback Yahoo Finance. */
export const getAssetCandlesticks = async (
  symbol: string,
  isin: string | undefined,
  range: CandleRangeKey,
  quoteSource: ScalableQuoteSource = 'CONSOLIDATED'
): Promise<CandlesticksSeries> => {
  const fn = httpsCallable(functions, 'getAssetCandlesticks');
  const res = await fn({ symbol, isin, range, quoteSource });
  const data = res.data as Partial<CandlesticksSeries> | null;
  return {
    source: data?.source ?? null,
    quoteSource: data?.quoteSource ?? null,
    currency: data?.currency ?? null,
    candles: Array.isArray(data?.candles) ? data.candles : [],
  };
};
