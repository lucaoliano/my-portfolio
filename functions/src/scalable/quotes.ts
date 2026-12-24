import { Firestore } from "firebase-admin/firestore";
import {
  BROKER_CANDLESTICKS_QUERY,
  BROKER_CHART_QUERY,
  BROKER_HOLDINGS_QUERY,
  BROKER_QUOTE_QUERY,
  BROKER_SECURITY_SEARCH_QUERY,
  QuotePerformanceEntry,
} from "../scalableQueries.js";
import {
  BATCH_QUOTES_QUERY,
  BatchQuoteInstrument,
  MAX_BATCH_QUOTE_ISINS,
  yearToDatePercent,
} from "../scalableInsights.js";
import { SCALABLE_ISIN_PATTERN } from "./config.js";
import {
  ScalableSecurityQuote,
  ScalableSessionContext,
  ScalableSeriesPoint,
  ScalableCandlePoint,
} from "./types.js";
import { executeScalableGraphQL } from "./client.js";
import { resolveScalableSessionContext, runInSession } from "./account.js";

export type ScalableQuoteSource = "CONSOLIDATED" | "MUNC" | "SEIX" | "XVES";

const ALLOWED_QUOTE_SOURCES = new Set<ScalableQuoteSource>([
  "CONSOLIDATED",
  "MUNC",
  "SEIX",
  "XVES",
]);

export async function readUserScalableQuoteSource(
  db: Firestore,
  userId: string,
): Promise<ScalableQuoteSource> {
  try {
    const prefSnap = await db.doc(`portfolios/${userId}/settings/preferences`).get();
    const raw = String(prefSnap.data()?.scalableQuoteSource || "").toUpperCase() as ScalableQuoteSource;
    return ALLOWED_QUOTE_SOURCES.has(raw) ? raw : "CONSOLIDATED";
  } catch {
    return "CONSOLIDATED";
  }
}

export async function fetchScalableOneDayFromChart(
  session: ScalableSessionContext,
  isin: string,
  currentPrice: number,
  userId?: string,
  db?: Firestore,
): Promise<{ dailyChangePercent: number; dailyChange: number } | null> {
  const normalizedIsin = isin.trim().toUpperCase();
  if (!SCALABLE_ISIN_PATTERN.test(normalizedIsin) || currentPrice <= 0) return null;
  try {
    const res = await executeScalableGraphQL(
      BROKER_CHART_QUERY,
      { isin: normalizedIsin, timeFrames: ["INTRADAY"], includeYearToDate: false },
      "BrokerChart",
      session.keyPair,
      session.accessToken,
      session.refreshToken,
      userId,
      db,
      session.idToken,
      session.sessionId,
    );
    session.accessToken = res.currentAccessToken;
    if (res.currentRefreshToken) session.refreshToken = res.currentRefreshToken;
    if (res.currentIdToken) session.idToken = res.currentIdToken;
    if (res.currentSessionId) session.sessionId = res.currentSessionId;

    const seriesList = res.data?.timeSeriesBySecurity || [];
    const oneDay = seriesList.find((s) => s.timeFrame === "INTRADAY") || seriesList[0];
    let refClose = Number(oneDay?.closingReferencePoint?.midPrice || 0);
    if (!Number.isFinite(refClose) || refClose <= 0) {
      // Fallback: chiusura precedente dalla prima candela o dalla serie settimanale
      const todayKey = new Date().toISOString().slice(0, 10);
      const pts = oneDay?.dataPoints || [];
      const prevPt = [...pts].reverse().find((pt) => (pt.timestampUtc?.time || "").slice(0, 10) < todayKey);
      const prevPrice = Number(prevPt?.midPrice || 0);
      if (Number.isFinite(prevPrice) && prevPrice > 0) refClose = prevPrice;
    }
    if (!Number.isFinite(refClose) || refClose <= 0) return null;
    const dailyChange = Math.round((currentPrice - refClose) * 10000) / 10000;
    const dailyChangePercent = Math.round(((currentPrice - refClose) / refClose) * 100 * 10000) / 10000;
    return { dailyChangePercent, dailyChange };
  } catch {
    return null;
  }
}

/**
 * Estrae la variazione percentuale giornaliera (ONE_DAY / INTRADAY / DAY) da quoteTick.performancesByTimeframe.
 * In Scalable `performance` è un rapporto decimale (es. 0.01 = +1.0%).
 */
export function extractOneDayChange(
  performances: QuotePerformanceEntry[] | undefined,
  midPrice: number,
): { dailyChangePercent?: number; dailyChange?: number } {
  if (!Array.isArray(performances) || performances.length === 0) return {};
  const priority = ["ONE_DAY", "INTRADAY", "DAY", "1D"];
  let oneDay: QuotePerformanceEntry | undefined;
  for (const tf of priority) {
    oneDay = performances.find((p) => String(p.timeframe || "").toUpperCase() === tf);
    if (oneDay) break;
  }
  if (!oneDay) {
    console.log(
      "[Scalable extractOneDayChange] No daily timeframe in:",
      performances.map((p) => p.timeframe).join(","),
    );
    return {};
  }
  const perf = Number(oneDay.performance);
  if (!Number.isFinite(perf)) return {};
  const dailyChangePercent = Math.round(perf * 100 * 10000) / 10000;
  const rawAbs = Number(oneDay.simpleAbsoluteReturn);
  const dailyChange = Number.isFinite(rawAbs) && rawAbs !== 0 ?
    Math.round(rawAbs * 10000) / 10000 :
    (midPrice > 0 ? Math.round((midPrice - midPrice / (1 + perf)) * 10000) / 10000 : undefined);
  return { dailyChangePercent, dailyChange };
}

// Se Scalable rifiuta la richiesta in blocco, per un po' si torna subito a quella per singolo titolo
const BATCH_QUOTES_RETRY_MS = 10 * 60 * 1000;

let batchQuotesDisabledUntil = 0;

/**
 * Recupera le quotazioni live da Scalable Capital (con performance giornaliera nativa)
 * per qualsiasi ISIN trattato sul broker.
 */
export async function fetchScalableSecurityQuotes(
  userId: string,
  db: Firestore,
  isins: string[],
  existingSession?: ScalableSessionContext,
): Promise<Record<string, ScalableSecurityQuote>> {
  const uniqueIsins = Array.from(
    new Set(
      isins
        .map((s) => s.trim().toUpperCase())
        .filter((s) => SCALABLE_ISIN_PATTERN.test(s)),
    ),
  ).slice(0, MAX_BATCH_QUOTE_ISINS);

  if (uniqueIsins.length === 0) return {};

  try {
    const session = existingSession ?? (await resolveScalableSessionContext(userId, db));
    if (!session) return {};
    const quoteSource = await readUserScalableQuoteSource(db, userId);
    const wantedSet = new Set(uniqueIsins);
    const out: Record<string, ScalableSecurityQuote> = {};

    const addQuote = async (
      isin: string,
      name: string | undefined,
      price: number,
      tick: BatchQuoteInstrument["quoteTick"],
      fallbackCurrency?: string,
    ) => {
      let { dailyChangePercent, dailyChange } = extractOneDayChange(tick?.performancesByTimeframe, price);
      if (dailyChangePercent === undefined) {
        const chartDaily = await fetchScalableOneDayFromChart(session, isin, price, userId, db);
        if (chartDaily) ({ dailyChangePercent, dailyChange } = chartDaily);
      }
      out[isin] = {
        isin,
        shortName: name || isin,
        longName: name || isin,
        regularMarketPrice: Math.round(price * 10000) / 10000,
        regularMarketChangePercent: dailyChangePercent,
        regularMarketChange: dailyChange,
        ytdChangePercent: yearToDatePercent(tick?.performancesByTimeframe),
        isOutdated: tick?.isOutdated === true,
        currency: (tick?.currency || fallbackCurrency || "EUR").toUpperCase(),
        marketTime: tick?.timestampUtc?.time,
      };
    };

    // 1. Una sola chiamata BrokerHoldings copre tutti i titoli in portafoglio senza race di token
    try {
      const data = await runInSession(
        session,
        BROKER_HOLDINGS_QUERY,
        {
          accountId: session.accountId,
          portfolioId: session.portfolioId,
          includeYearToDate: true,
          quoteSource,
        },
        "BrokerHoldings",
        userId,
        db,
      );
      for (const item of data?.account?.brokerPortfolio?.inventory?.items || []) {
        const isin = (item.isin || "").trim().toUpperCase();
        if (!isin || !wantedSet.has(isin)) continue;
        const qty = Number(item.inventory?.position?.filled || 0);
        const mid = Number(item.quoteTick?.midPrice || 0);
        const val = Number(item.portfolioIsinPerformance?.valuation || 0);
        const priceFromVal = qty > 0 && val > 0 ? val / qty : 0;
        const currentPrice = mid > 0 ? mid : priceFromVal;
        if (currentPrice <= 0) continue;
        await addQuote(isin, item.name, currentPrice, item.quoteTick, item.portfolioIsinPerformance?.currency);
      }
    } catch (holdingsErr) {
      console.warn("[Scalable BrokerHoldings quotes] Falling back to Quotes:", holdingsErr);
    }

    // 2. Gli altri ISIN (es. crypto ETP, watchlist, venduti) in un'unica richiesta
    const missing = () => uniqueIsins.filter((isin) => !out[isin]);
    if (missing().length > 0 && Date.now() >= batchQuotesDisabledUntil) {
      try {
        const data = await runInSession(
          session, BATCH_QUOTES_QUERY, { isins: missing(), quoteSource }, "Quotes", userId, db,
        );
        const items = data?.financialInstruments?.items;
        if (!Array.isArray(items)) throw new Error("Scalable GraphQL: quotazioni assenti nella risposta.");
        for (const item of items) {
          const isin = (item.isin || "").trim().toUpperCase();
          const price = Number(item.quoteTick?.midPrice || 0);
          if (!wantedSet.has(isin) || out[isin] || !(price > 0)) continue;
          await addQuote(isin, item.name, price, item.quoteTick);
        }
      } catch (batchErr) {
        batchQuotesDisabledUntil = Date.now() + BATCH_QUOTES_RETRY_MS;
        console.warn("[Scalable Quotes] Falling back to BrokerQuote:", batchErr);
      }
    }

    // 3. Quelli ancora senza prezzo, uno per uno
    for (const isin of missing()) {
      try {
        const data = await runInSession(
          session,
          BROKER_QUOTE_QUERY,
          {
            accountId: session.accountId,
            portfolioId: session.portfolioId,
            isin,
            includeYearToDate: true,
            quoteSource,
          },
          "BrokerQuote",
          userId,
          db,
        );
        const sec = data?.account?.brokerPortfolio?.security;
        const price = Number(sec?.quoteTick?.midPrice || 0);
        if (sec && price > 0) await addQuote((sec.isin || isin).toUpperCase(), sec.name, price, sec.quoteTick);
      } catch (qErr) {
        console.warn(`[Scalable BrokerQuote] ${isin} failed:`, qErr);
      }
    }
    return out;
  } catch (err) {
    console.warn("[Scalable BrokerQuote] Lookup skipped, falling back to Yahoo:", err);
    return {};
  }
}

/**
 * Cerca strumenti nel catalogo Scalable Capital per nome o ISIN (solo se l'account Scalable è connesso).
 */
export async function searchScalableSecurities(
  userId: string,
  db: Firestore,
  searchTerm: string,
): Promise<Array<{ isin: string; name: string; type: string }>> {
  const term = searchTerm.trim();
  if (!term) return [];
  try {
    const session = await resolveScalableSessionContext(userId, db);
    if (!session) return [];
    const res = await executeScalableGraphQL(
      BROKER_SECURITY_SEARCH_QUERY,
      {
        accountId: session.accountId,
        portfolioId: session.portfolioId,
        searchTerm: term,
        includeYearToDate: false,
        quoteSource: "CONSOLIDATED",
      },
      "BrokerSecuritySearch",
      session.keyPair,
      session.accessToken,
      session.refreshToken,
      userId,
      db,
      session.idToken,
      session.sessionId,
    );
    const items = res.data?.account?.brokerPortfolio?.simpleSecuritySearch?.items || [];
    return items
      .filter((item): item is { isin: string; name?: string; type?: string } => !!item?.isin && SCALABLE_ISIN_PATTERN.test(item.isin))
      .slice(0, 8)
      .map((item) => ({
        isin: item.isin.toUpperCase(),
        name: item.name || item.isin,
        type: item.type || "ETF",
      }));
  } catch (err) {
    console.warn("[Scalable SecuritySearch] Fallback to Yahoo only:", err);
    return [];
  }
}

export type ScalableCandlestickTimeFrame =
  | "INTRADAY"
  | "TWO_DAYS"
  | "ONE_WEEK"
  | "ONE_MONTH"
  | "THREE_MONTHS"
  | "SIX_MONTHS"
  | "YEAR_TO_DATE"
  | "ONE_YEAR"
  | "MAX";

const ALLOWED_CANDLE_TIMEFRAMES = new Set<ScalableCandlestickTimeFrame>([
  "INTRADAY",
  "TWO_DAYS",
  "ONE_WEEK",
  "ONE_MONTH",
  "THREE_MONTHS",
  "SIX_MONTHS",
  "YEAR_TO_DATE",
  "ONE_YEAR",
  "MAX",
]);

/**
 * Recupera candele OHLC native per un ISIN da Scalable (`candlesticksTimeSeries`).
 * Restituisce null se Scalable non è connesso o non espone dati per la coppia fonte/timeframe.
 */
export async function fetchScalableCandlesticks(
  userId: string,
  db: Firestore,
  isin: string,
  timeFrame: ScalableCandlestickTimeFrame,
  quoteSource: ScalableQuoteSource = "CONSOLIDATED",
  existingSession?: ScalableSessionContext,
): Promise<{
  currency: string;
  quoteSource: ScalableQuoteSource;
  candles: ScalableCandlePoint[];
} | null> {
  const normalizedIsin = isin.trim().toUpperCase();
  if (!SCALABLE_ISIN_PATTERN.test(normalizedIsin)) return null;
  if (!ALLOWED_CANDLE_TIMEFRAMES.has(timeFrame)) return null;
  const source: ScalableQuoteSource = ALLOWED_QUOTE_SOURCES.has(quoteSource) ? quoteSource : "CONSOLIDATED";

  try {
    const session = existingSession ?? (await resolveScalableSessionContext(userId, db));
    if (!session) return null;

    const candleRes = await executeScalableGraphQL(
      BROKER_CANDLESTICKS_QUERY,
      { isin: normalizedIsin, source, timeFrames: [timeFrame] },
      "BrokerCandlesticks",
      session.keyPair,
      session.accessToken,
      session.refreshToken,
      userId,
      db,
      session.idToken,
      session.sessionId,
    );
    const ts = candleRes.data?.candlesticksTimeSeries;
    if (!ts || !Array.isArray(ts.candlesticks)) return null;
    const series = ts.candlesticks.find((c) => c.timeFrame === timeFrame) || ts.candlesticks[0];
    if (!series || !Array.isArray(series.dataPoints)) return null;

    const candles: ScalableCandlePoint[] = [];
    for (const dp of series.dataPoints) {
      const open = Number(dp.open);
      const high = Number(dp.high);
      const low = Number(dp.low);
      const close = Number(dp.close);
      const time = dp.startTimestamp?.time || dp.endTimestamp?.time || "";
      const endTime = dp.endTimestamp?.time || dp.startTimestamp?.time || time;
      if (
        !time ||
        !Number.isFinite(open) || open <= 0 ||
        !Number.isFinite(high) || high <= 0 ||
        !Number.isFinite(low) || low <= 0 ||
        !Number.isFinite(close) || close <= 0
      ) {
        continue;
      }
      candles.push({
        time,
        endTime,
        open,
        high: Math.max(high, open, close),
        low: Math.min(low, open, close),
        close,
      });
    }
    candles.sort((a, b) => a.time.localeCompare(b.time));
    if (candles.length === 0) return null;
    return {
      currency: (ts.currency || "EUR").toUpperCase(),
      quoteSource: source,
      candles,
    };
  } catch (err) {
    console.warn(
      `[fetchScalableCandlesticks] ${normalizedIsin} (${timeFrame}/${source}) skipped:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

/**
 * Recupera la serie storica nativa per un ISIN da Scalable (`timeSeriesBySecurity`).
 * Restituisce null se Scalable non è connesso o non espone dati per il titolo.
 */
export async function fetchScalableIsinSeries(
  userId: string,
  db: Firestore,
  isin: string,
  fromDate: string,
  interval: "1d" | "1wk",
  existingSession?: ScalableSessionContext,
): Promise<{ currency: string | null; points: ScalableSeriesPoint[] } | null> {
  const normalizedIsin = isin.trim().toUpperCase();
  if (!SCALABLE_ISIN_PATTERN.test(normalizedIsin)) return null;
  try {
    const session = existingSession ?? (await resolveScalableSessionContext(userId, db));
    if (!session) return null;
    const timeFrame = interval === "1d" ? "ONE_YEAR" : "MAX";
    const res = await executeScalableGraphQL(
      BROKER_CHART_QUERY,
      { isin: normalizedIsin, timeFrames: [timeFrame], includeYearToDate: true },
      "BrokerChart",
      session.keyPair,
      session.accessToken,
      session.refreshToken,
      userId,
      db,
      session.idToken,
      session.sessionId,
    );
    const seriesList = res.data?.timeSeriesBySecurity || [];
    const matching = seriesList.find((s) => s.timeFrame === timeFrame) || seriesList[0];

    const byDate = new Map<string, number>();
    let resolvedCurrency = matching?.currency ? matching.currency.toUpperCase() : "EUR";
    if (matching) {
      const rawPoints = [
        ...(matching.dataPoints || []),
        ...(matching.closingReferencePoint ? [matching.closingReferencePoint] : []),
      ];
      for (const pt of rawPoints) {
        const price = Number(pt.midPrice);
        const time = pt.timestampUtc?.time;
        if (!Number.isFinite(price) || price <= 0 || !time) continue;
        const dateStr = time.slice(0, 10);
        if (dateStr >= fromDate) {
          byDate.set(dateStr, price);
        }
      }
    }

    // Fallback su candlesticksTimeSeries se timeSeriesBySecurity non ha restituito punti
    if (byDate.size === 0) {
      const candleRes = await executeScalableGraphQL(
        BROKER_CANDLESTICKS_QUERY,
        { isin: normalizedIsin, source: "CONSOLIDATED", timeFrames: [timeFrame] },
        "BrokerCandlesticks",
        session.keyPair,
        session.accessToken,
        session.refreshToken,
        userId,
        db,
        session.idToken,
        session.sessionId,
      ).catch(() => null);
      const ts = candleRes?.data?.candlesticksTimeSeries;
      if (ts?.currency) resolvedCurrency = ts.currency.toUpperCase();
      const candleSeries = ts?.candlesticks?.find((c) => c.timeFrame === timeFrame) || ts?.candlesticks?.[0];
      for (const dp of candleSeries?.dataPoints || []) {
        const close = Number(dp.close);
        const time = dp.endTimestamp?.time || dp.startTimestamp?.time;
        if (!Number.isFinite(close) || close <= 0 || !time) continue;
        const dateStr = time.slice(0, 10);
        if (dateStr >= fromDate) {
          byDate.set(dateStr, close);
        }
      }
    }

    const points = Array.from(byDate.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, close]) => ({ date, close }));
    if (points.length === 0) return null;
    return {
      currency: resolvedCurrency,
      points,
    };
  } catch (err) {
    console.warn(`[fetchScalableIsinSeries] ${normalizedIsin} fallback to Yahoo:`, err instanceof Error ? err.message : String(err));
    return null;
  }
}
