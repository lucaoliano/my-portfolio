import {
  CandleRangeKey,
  CandlesticksSeries,
  ScalableQuoteSource,
  WeeklySeries,
  getAssetCandlesticks,
  getWeeklyCloses,
} from './yahooFinance';

/**
 * Chiusure storiche (Scalable per gli ISIN collegati, poi Yahoo Finance) tenute in memoria per la giornata:
 * grafici, rendimento per periodo e ricostruzione dello storico condividono lo stesso download.
 */
const cache = new Map<string, Promise<Record<string, WeeklySeries>>>();
const candleCache = new Map<string, { fetchedAt: number; promise: Promise<CandlesticksSeries> }>();
const CANDLE_INTRADAY_TTL_MS = 5 * 60 * 1000;
const CANDLE_DAILY_TTL_MS = 60 * 60 * 1000;

const daysAgo = (days: number) => {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString().slice(0, 10);
};

export const fetchCloses = (symbols: string[], from: string, interval: '1d' | '1wk'): Promise<Record<string, WeeklySeries>> => {
  const sorted = [...symbols].sort();
  const key = `${new Date().toDateString()}|${interval}|${from}|${sorted.join(',')}`;
  let pending = cache.get(key);
  if (!pending) {
    pending = getWeeklyCloses(sorted, from, interval);
    // Un errore non resta in memoria: al prossimo tentativo si riprova
    pending.catch(() => cache.delete(key));
    cache.set(key, pending);
  }
  return pending;
};

/** Chiusure giornaliere dell'ultimo anno (più una settimana di margine per il punto di partenza) */
export const fetchDailyYear = (symbols: string[]) => fetchCloses(symbols, daysAgo(372), '1d');

/** Chiusure settimanali degli ultimi cinque anni */
export const fetchWeeklyFiveYears = (symbols: string[]) => fetchCloses(symbols, daysAgo(5 * 366), '1wk');

/** Candele OHLC con cache in memoria (5 min su 1G, 1 ora sui periodi più lunghi) */
export const fetchCandlesticks = (
  symbol: string,
  isin: string | undefined,
  range: CandleRangeKey,
  quoteSource: ScalableQuoteSource = 'CONSOLIDATED'
): Promise<CandlesticksSeries> => {
  const key = `${symbol}|${isin || ''}|${range}|${quoteSource}`;
  const ttl = range === '1G' ? CANDLE_INTRADAY_TTL_MS : CANDLE_DAILY_TTL_MS;
  const now = Date.now();
  const cached = candleCache.get(key);
  if (cached && now - cached.fetchedAt < ttl) {
    return cached.promise;
  }
  const promise = getAssetCandlesticks(symbol, isin, range, quoteSource);
  promise.catch(() => {
    const current = candleCache.get(key);
    if (current?.promise === promise) candleCache.delete(key);
  });
  candleCache.set(key, { fetchedAt: now, promise });
  return promise;
};
