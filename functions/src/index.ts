import { getApps, initializeApp } from "firebase-admin/app";
import { Firestore, getFirestore } from "firebase-admin/firestore";
import { onCall, HttpsError, CallableRequest } from "firebase-functions/v2/https";
import { setGlobalOptions } from "firebase-functions/v2";
import YahooFinance from "yahoo-finance2";
import { assertAuthorizedRequest, enforceRateLimit } from "./authGuard.js";
import { penceToPounds } from "./currency.js";

if (!getApps().length) {
  initializeApp();
}

// Limita le istanze per contenere i costi in caso di abuso
setGlobalOptions({ maxInstances: 10 });

const SCALABLE_QUOTE_TTL_MS = 5 * 60 * 1000;

import {
  testScalableMcp,
  syncScalablePortfolio,
  getScalableSavingsPlans,
  getScalableSavingsPlanCosts,
  getScalablePriceAlerts,
  getScalableTaxReport,
  getScalableWatchlist,
  getScalableSecurityNews,
  getScalablePerformanceMatrix,
  startScalableDeviceAuth,
  pollScalableDeviceAuth,
  cancelScalableDeviceAuth,
  disconnectScalableAccount,
  deleteUserAccount,
  refreshScalableSession,
  secureScalableConfig,
  getScalableChart,
  fetchScalableSecurityQuotes,
  fetchScalableIsinSeries,
  fetchScalableCandlesticks,
  ScalableCandlestickTimeFrame,
  ScalableQuoteSource,
  resolveScalableSessionContext,
  searchScalableSecurities,
  readUserScalableQuoteSource,
} from "./scalableMcp.js";

export {
  testScalableMcp,
  syncScalablePortfolio,
  getScalableSavingsPlans,
  getScalableSavingsPlanCosts,
  getScalablePriceAlerts,
  getScalableTaxReport,
  getScalableWatchlist,
  getScalableSecurityNews,
  getScalablePerformanceMatrix,
  startScalableDeviceAuth,
  pollScalableDeviceAuth,
  cancelScalableDeviceAuth,
  disconnectScalableAccount,
  deleteUserAccount,
  refreshScalableSession,
  secureScalableConfig,
  getScalableChart,
};

const yf = new YahooFinance({ suppressNotices: ["yahooSurvey", "ripHistorical"] });

type SearchQuote = {
  symbol?: string;
  shortname?: string;
  longname?: string;
  exchange?: string;
  quoteType?: string;
};

type MarketQuote = {
  symbol?: string;
  shortName?: string;
  longName?: string;
  regularMarketPrice?: number;
  regularMarketChangePercent?: number;
  regularMarketChange?: number;
  hasDailyChange?: boolean;
  currency?: string;
  ytdChangePercent?: number | null;
  isOutdated?: boolean;
  /** "scalable" = prezzo sincronizzato da Scalable */
  source?: "scalable" | "yahoo";
  /** Ora di mercato dell'ultimo prezzo (ISO) */
  marketTime?: string;
  regularMarketTime?: Date | string | number;
};

// Endpoint per la ricerca dei ticker
export const searchSymbol = onCall(async (request: CallableRequest<{ query?: string }>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato per eseguire questa ricerca");

  const rawQuery = typeof request.data?.query === "string" ? request.data.query.trim() : "";
  if (!rawQuery || rawQuery.length > 80) {
    throw new HttpsError(
      "invalid-argument",
      "Il parametro 'query' deve avere tra 1 e 80 caratteri",
    );
  }

  const trimmedQuery = rawQuery;
  const db = getFirestore();
  await enforceRateLimit(db, userId, "searchSymbol", { windowMs: 60_000, maxInWindow: 30 });
  const isIsinQuery = ISIN_PATTERN.test(trimmedQuery.toUpperCase());
  const normalizedIsin = isIsinQuery ? trimmedQuery.toUpperCase() : undefined;

  try {
    const [response, scalableResults] = await Promise.all([
      yf.search(trimmedQuery, { quotesCount: 10, newsCount: 0 }),
      searchScalableSecurities(userId, db, trimmedQuery),
    ]);

    // Filtriamo per EQUITY ed ETF
    const yahooResults = ((response.quotes ?? []) as SearchQuote[])
      .filter((q: SearchQuote) => q.quoteType === "EQUITY" || q.quoteType === "ETF")
      .map((q: SearchQuote) => ({
        symbol: q.symbol,
        shortname: q.shortname || q.longname,
        longname: q.longname,
        exchange: q.exchange,
        quoteType: q.quoteType,
        ...(normalizedIsin ? { isin: normalizedIsin } : {}),
      }));

    // Se l'utente ha cercato per ISIN (o Scalable ha risposto), includi i titoli Scalable con ISIN esatto
    const seen = new Set(yahooResults.map((r) => (r.isin || r.symbol || "").toUpperCase()));
    const merged = [...yahooResults];
    for (const s of scalableResults) {
      if (seen.has(s.isin)) continue;
      seen.add(s.isin);
      merged.push({
        symbol: s.isin,
        shortname: s.name,
        longname: s.name,
        exchange: "Scalable",
        quoteType: s.type,
        isin: s.isin,
      });
    }

    return { results: merged };
  } catch (error: unknown) {
    console.error("Error calling Yahoo Finance search:", error instanceof Error ? error.message : String(error));
    throw new HttpsError(
      "internal",
      "Errore durante la comunicazione con Yahoo Finance",
    );
  }
});

// Endpoint per il recupero delle quote
export const getQuotes = onCall(async (request: CallableRequest<{ symbols?: string[]; forceRefresh?: boolean }>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato per recuperare le quotazioni");

  const rawSymbols = request.data?.symbols; // string[]
  const symbols = Array.from(
    new Set(
      (Array.isArray(rawSymbols) ? rawSymbols : [])
        .filter((s): s is string => typeof s === "string")
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && s.length <= 24),
    ),
  ).slice(0, 60);
  if (symbols.length === 0) {
    return { quotes: [] };
  }

  const forceRefresh = request.data.forceRefresh === true;
  const db = getFirestore();
  await enforceRateLimit(db, userId, "getQuotes", { windowMs: 60_000, maxInWindow: 40 });
  const finalQuotes: MarketQuote[] = [];
  const missingSymbols: string[] = [];

  try {
    // 1. Check if user has fresh Scalable quotes saved for any of the requested symbols
    let scalableQuotes: Record<string, {
      regularMarketPrice?: number;
      shortName?: string;
      longName?: string;
      regularMarketChangePercent?: number;
      regularMarketChange?: number;
      hasDailyChange?: boolean;
      ytdChangePercent?: number | null;
      isOutdated?: boolean;
      marketTime?: string;
      currency?: string;
      updatedAt?: string;
    }> = {};
    try {
      const sqSnap = await db.doc(`portfolios/${userId}/settings/scalable_quotes`).get();
      if (sqSnap.exists) {
        scalableQuotes = (sqSnap.data() as typeof scalableQuotes) || {};
      }
    } catch (e) {
      console.warn("Could not read scalable_quotes in getQuotes:", e);
    }

    const nowMs = Date.now();
    for (const sym of symbols) {
      const sq = scalableQuotes[sym];
      const updatedMs = sq?.updatedAt ? new Date(sq.updatedAt).getTime() : 0;
      const isFresh = !forceRefresh && updatedMs > 0 && (nowMs - updatedMs) < SCALABLE_QUOTE_TTL_MS;
      if (sq && (sq.regularMarketPrice ?? 0) > 0 && isFresh) {
        finalQuotes.push({
          symbol: sym,
          shortName: sq.shortName || sq.longName || sym,
          longName: sq.longName,
          regularMarketPrice: sq.regularMarketPrice,
          regularMarketChangePercent: sq.regularMarketChangePercent || 0,
          regularMarketChange: sq.regularMarketChange || 0,
          hasDailyChange: sq.hasDailyChange === true || typeof sq.regularMarketChangePercent === "number",
          currency: sq.currency || "EUR",
          source: "scalable",
          ytdChangePercent: sq.ytdChangePercent ?? null,
          isOutdated: sq.isOutdated === true,
          ...(sq.marketTime ? { marketTime: sq.marketTime } : {}),
        });
      } else {
        missingSymbols.push(sym);
      }
    }

    // 2. For missing/stale symbols, try Scalable live BrokerQuote by ISIN first
    const yahooMissingSymbols: string[] = [];
    if (missingSymbols.length > 0) {
      const symbolToIsin = await resolveSymbolToIsinMap(userId, db, missingSymbols);

      const candidateIsins = Array.from(new Set(symbolToIsin.values()));
      const scalableFetched = candidateIsins.length > 0 ?
        await fetchScalableSecurityQuotes(userId, db, candidateIsins) :
        {};

      const quotesCacheUpdate: Record<string, unknown> = {};
      const nowIso = new Date().toISOString();
      for (const sym of missingSymbols) {
        const isin = symbolToIsin.get(sym);
        const sq = isin ? scalableFetched[isin] : undefined;
        if (sq && sq.regularMarketPrice > 0) {
          const hasNativeDaily = typeof sq.regularMarketChangePercent === "number";
          finalQuotes.push({
            symbol: sym,
            shortName: sq.shortName,
            longName: sq.longName,
            regularMarketPrice: sq.regularMarketPrice,
            regularMarketChangePercent: sq.regularMarketChangePercent ?? 0,
            regularMarketChange: sq.regularMarketChange ?? 0,
            hasDailyChange: hasNativeDaily,
            currency: sq.currency,
            source: "scalable",
            ytdChangePercent: sq.ytdChangePercent ?? null,
            isOutdated: sq.isOutdated === true,
            marketTime: sq.marketTime,
          });
          const cacheEntry = {
            symbol: sym,
            shortName: sq.shortName,
            longName: sq.longName,
            regularMarketPrice: sq.regularMarketPrice,
            hasDailyChange: hasNativeDaily,
            ytdChangePercent: sq.ytdChangePercent ?? null,
            isOutdated: sq.isOutdated === true,
            ...(hasNativeDaily ? { regularMarketChangePercent: sq.regularMarketChangePercent } : {}),
            ...(sq.regularMarketChange !== undefined ? { regularMarketChange: sq.regularMarketChange } : {}),
            ...(sq.marketTime ? { marketTime: sq.marketTime } : {}),
            currency: sq.currency,
            updatedAt: nowIso,
          };
          quotesCacheUpdate[sym] = cacheEntry;
          if (isin && isin !== sym) {
            quotesCacheUpdate[isin] = {
              ...cacheEntry,
              symbol: isin,
            };
          }
        } else {
          yahooMissingSymbols.push(sym);
        }
      }

      if (Object.keys(quotesCacheUpdate).length > 0) {
        await db.doc(`portfolios/${userId}/settings/scalable_quotes`).set(quotesCacheUpdate, { merge: true })
          .catch((cacheErr) => console.warn("Could not persist Scalable quotes cache:", cacheErr));
      }
    }

    // 3. Fetch remaining symbols from Yahoo Finance (resolving ISINs if needed)
    let yahooFailed = false;
    if (yahooMissingSymbols.length > 0) {
      const resolved = await Promise.all(
        yahooMissingSymbols.map(async (s) => [s, ISIN_PATTERN.test(s) ? await resolveYahooSymbol(s) : s] as const),
      );
      const yahooToOriginals = new Map<string, string[]>();
      for (const [original, ySym] of resolved) {
        if (!ySym) continue;
        const list = yahooToOriginals.get(ySym) || [];
        list.push(original);
        yahooToOriginals.set(ySym, list);
      }
      const yahooSymbols = Array.from(yahooToOriginals.keys());

      if (yahooSymbols.length > 0) {
        let quotesArray: MarketQuote[] = [];
        try {
          const results = await yf.quote(yahooSymbols);
          quotesArray = Array.isArray(results) ? (results as MarketQuote[]) : [results as MarketQuote];
        } catch (yfErr) {
          console.warn("Yahoo Finance batch quote failed, retrying per symbol:", yfErr);
          const settled = await Promise.allSettled(yahooSymbols.map((s) => yf.quote(s)));
          let fulfilledCount = 0;
          for (const item of settled) {
            if (item.status === "fulfilled" && item.value) {
              fulfilledCount++;
              const val = item.value;
              if (Array.isArray(val)) quotesArray.push(...(val as MarketQuote[]));
              else quotesArray.push(val as MarketQuote);
            }
          }
          if (fulfilledCount === 0) {
            yahooFailed = true;
          }
        }

        for (const rawQuote of quotesArray) {
          const q = rawQuote && penceToPounds(rawQuote);
          if (q && q.symbol && typeof q.regularMarketPrice === "number") {
            const originals = yahooToOriginals.get(q.symbol) || [q.symbol];
            for (const orig of originals) {
              finalQuotes.push({
                symbol: orig,
                shortName: q.shortName || q.longName || orig,
                longName: q.longName,
                regularMarketPrice: q.regularMarketPrice,
                regularMarketChangePercent: q.regularMarketChangePercent,
                regularMarketChange: q.regularMarketChange,
                currency: q.currency || "EUR",
                source: "yahoo",
                marketTime: q.regularMarketTime ? new Date(q.regularMarketTime).toISOString() : undefined,
              });
            }
          }
        }
      }
    }

    return { quotes: finalQuotes, yahooFailed };
  } catch (error: unknown) {
    console.error("Error in getQuotes:", error instanceof Error ? error.message : String(error));
    if (finalQuotes.length > 0) {
      return { quotes: finalQuotes };
    }
    throw new HttpsError(
      "internal",
      "Errore durante il recupero delle quotazioni",
    );
  }
});

// Endpoint per il recupero del prezzo storico (Scalable per primo, poi fallback Yahoo Finance)
export const getHistoricalPrice = onCall(async (request: CallableRequest<{ symbol?: string; date?: string }>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato per recuperare il prezzo storico");

  const symbol = typeof request.data?.symbol === "string" ? request.data.symbol.trim() : "";
  const date = typeof request.data?.date === "string" ? request.data.date.trim() : "";
  const parsedDate = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00.000Z`) : null;
  if (
    !symbol ||
    symbol.length > 24 ||
    !parsedDate ||
    Number.isNaN(parsedDate.getTime()) ||
    parsedDate.toISOString().slice(0, 10) !== date
  ) {
    throw new HttpsError(
      "invalid-argument",
      "Servono un simbolo valido (max 24 caratteri) e una data nel formato AAAA-MM-GG.",
    );
  }
  const db = getFirestore();
  await enforceRateLimit(db, userId, "getHistoricalPrice", { windowMs: 60_000, maxInWindow: 40 });

  const shiftIsoDate = (base: Date, deltaDays: number) => {
    const d = new Date(base);
    d.setUTCDate(d.getUTCDate() + deltaDays);
    return d.toISOString().slice(0, 10);
  };

  const closeOnYahoo = async (sym: string) => {
    // Finestra di 5 giorni fino alla data scelta: copre weekend e festività
    const endDate = shiftIsoDate(parsedDate, 1);
    const startDate = shiftIsoDate(parsedDate, -4);
    const rows = await yf.historical(sym, { period1: startDate, period2: endDate });
    const last = rows && rows.length > 0 ? rows[rows.length - 1] : null;
    return last ? { close: last.close, date: new Date(last.date).toISOString().slice(0, 10) } : null;
  };

  const resolveFxToEur = async (currency: string | null): Promise<number | null> => {
    if (!currency) return null;
    if (currency === "EUR") return 1;
    try {
      const fx = await closeOnYahoo(`${currency}EUR=X`);
      return fx ? fx.close : null;
    } catch {
      return null;
    }
  };

  try {
    const symbolToIsin = await resolveSymbolToIsinMap(userId, db, [symbol]);
    const candidateIsin = symbolToIsin.get(symbol) ?? "";

    // 1. Tentativo su Scalable Capital quando è noto un ISIN e la sessione broker è attiva
    if (candidateIsin) {
      const scalableSession = await resolveScalableSessionContext(userId, db).catch(() => null);
      if (scalableSession) {
        const oneYearAgo = shiftIsoDate(new Date(), -365);
        const dailyStart = shiftIsoDate(parsedDate, -4);
        const weeklyStart = shiftIsoDate(parsedDate, -10);

        const tryScalableWindow = async (from: string, interval: "1d" | "1wk") => {
          const sc = await fetchScalableIsinSeries(userId, db, candidateIsin, from, interval, scalableSession);
          if (!sc) return null;
          const upToDate = sc.points.filter((p) => p.date <= date);
          const last = upToDate[upToDate.length - 1];
          if (!last || last.close <= 0) return null;
          return { price: last.close, date: last.date, currency: (sc.currency || "EUR").toUpperCase() };
        };

        const scPoint =
          (date >= oneYearAgo ? await tryScalableWindow(dailyStart, "1d") : null) ??
          (await tryScalableWindow(weeklyStart, "1wk"));
        if (scPoint) {
          const fxRateToEur = await resolveFxToEur(scPoint.currency);
          return {
            price: scPoint.price,
            currency: scPoint.currency,
            priceDate: scPoint.date,
            fxRateToEur,
            source: "scalable" as const,
          };
        }
      }
    }

    // 2. Fallback su Yahoo Finance (traducendo eventuale ISIN nel ticker migliore)
    const yahooSymbol = ISIN_PATTERN.test(symbol.toUpperCase()) ?
      await resolveYahooSymbol(symbol.toUpperCase()) :
      symbol;
    if (!yahooSymbol) return { price: null, currency: null, priceDate: null, fxRateToEur: null };

    const close = await closeOnYahoo(yahooSymbol);
    if (!close) return { price: null, currency: null, priceDate: null, fxRateToEur: null };

    // Valuta di quotazione e cambio verso l'euro dello stesso giorno: il prezzo da solo non basta
    let currency: string | null = null;
    try {
      const q = await yf.quote(yahooSymbol);
      currency = (q as { currency?: string } | undefined)?.currency ?? null;
    } catch {
      currency = null;
    }
    // Le quotazioni in pence (GBp) arrivano in centesimi di sterlina
    let price = close.close;
    if (currency === "GBp" || currency === "GBX") {
      price = price / 100;
      currency = "GBP";
    }
    currency = currency ? currency.toUpperCase() : null;
    const fxRateToEur = await resolveFxToEur(currency);
    return { price, currency, priceDate: close.date, fxRateToEur, yahooSymbol, source: "yahoo" as const };
  } catch (error: unknown) {
    console.error(`Error calling Yahoo Finance historical for ${symbol} on ${date}:`, error instanceof Error ? error.message : String(error));
    throw new HttpsError(
      "internal",
      "Errore durante il recupero del prezzo storico",
    );
  }
});

type DailyChange = {
  changePercent: number;
  yahooSymbol: string;
  marketTime?: string;
  source: "scalable" | "yahoo";
};

const ISIN_PATTERN = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;

/**
 * Mappa simboli (ISIN diretti o ticker usati nelle transazioni dell'utente) al rispettivo ISIN.
 * Le coppie FX (`*=X`) vengono ignorate.
 */
async function resolveSymbolToIsinMap(
  userId: string,
  db: Firestore,
  symbols: string[],
): Promise<Map<string, string>> {
  const symbolToIsin = new Map<string, string>();
  const nonFx = Array.from(new Set(symbols)).filter((s) => s && !/=X$/i.test(s));
  for (const sym of nonFx) {
    const upper = sym.toUpperCase();
    if (ISIN_PATTERN.test(upper)) symbolToIsin.set(sym, upper);
  }
  const needLookup = nonFx.filter((s) => !symbolToIsin.has(s));
  if (needLookup.length === 0) return symbolToIsin;
  try {
    const txCol = db.collection(`portfolios/${userId}/transactions`);
    for (let i = 0; i < needLookup.length; i += 30) {
      const chunk = needLookup.slice(i, i + 30);
      const txSnap = await txCol.where("symbol", "in", chunk).get();
      txSnap.forEach((docSnap) => {
        const d = docSnap.data();
        const sym = typeof d.symbol === "string" ? d.symbol : "";
        const isin = typeof d.isin === "string" ? d.isin.trim().toUpperCase() : "";
        if (sym && isin && ISIN_PATTERN.test(isin) && !symbolToIsin.has(sym)) {
          symbolToIsin.set(sym, isin);
        }
      });
    }
  } catch (err) {
    console.warn("Could not inspect transaction ISINs:", err);
  }
  return symbolToIsin;
}
// Borse in euro preferite per abbinare l'ISIN a una quotazione Yahoo con la stessa valuta di Scalable
const UNRESOLVED_ISIN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const EUR_EXCHANGES = ["GER", "FRA", "AMS", "MIL", "PAR", "BRU", "MCE", "LIS", "VIE"];

/**
 * Risolve un ISIN nel simbolo Yahoo Finance più adatto, con cache server-side in Firestore
 * (collezione `yahoo_symbols`, non esposta al client dalle regole).
 */
async function resolveYahooSymbol(isin: string): Promise<string | null> {
  const db = getFirestore();
  const cacheRef = db.doc(`yahoo_symbols/${isin}`);
  const cached = await cacheRef.get();
  if (cached.exists) {
    const symbol = (cached.data()?.symbol as string | null) ?? null;
    const age = Date.now() - Date.parse(String(cached.data()?.resolvedAt || ""));
    // Un ISIN non trovato si ricerca dopo una settimana: Yahoo può aggiungerlo più tardi
    if (symbol || age < UNRESOLVED_ISIN_TTL_MS) return symbol;
  }
  try {
    const res = await yf.search(isin, { quotesCount: 10, newsCount: 0 });
    const candidates = ((res.quotes ?? []) as SearchQuote[]).filter(
      (q) => !!q.symbol && (q.quoteType === "ETF" || q.quoteType === "EQUITY" || q.quoteType === "MUTUALFUND"),
    );
    const preferred = candidates.find((q) => EUR_EXCHANGES.includes(q.exchange ?? "")) ?? candidates[0];
    const symbol = preferred?.symbol ?? null;
    await cacheRef.set({ symbol, resolvedAt: new Date().toISOString() });
    return symbol;
  } catch (err) {
    console.warn(`Yahoo symbol lookup failed for ${isin}:`, err instanceof Error ? err.message : String(err));
    return null;
  }
}

/**
 * Variazione percentuale di oggi per ISIN o ticker: prova prima Scalable Capital,
 * poi ripiega su Yahoo Finance solo per i titoli non coperti o se Scalable non è attivo.
 */
export const getDailyChanges = onCall(async (request: CallableRequest<{ symbols?: string[] }>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato per recuperare le variazioni giornaliere");
  const symbols = (request.data.symbols ?? []).filter((s) => typeof s === "string").slice(0, 50);
  if (symbols.length === 0) {
    return { changes: {} };
  }
  const db = getFirestore();
  await enforceRateLimit(db, userId, "getDailyChanges", { windowMs: 60_000, maxInWindow: 40 });

  const changes: Record<string, DailyChange> = {};
  const symbolToIsin = await resolveSymbolToIsinMap(userId, db, symbols);
  const candidateIsins = Array.from(new Set(symbolToIsin.values()));
  if (candidateIsins.length > 0) {
    const scalableFetched: Awaited<ReturnType<typeof fetchScalableSecurityQuotes>> =
      await fetchScalableSecurityQuotes(userId, db, candidateIsins).catch(() => ({}));
    for (const sym of symbols) {
      const isin = symbolToIsin.get(sym);
      const sq = isin ? scalableFetched[isin] : undefined;
      if (sq && typeof sq.regularMarketChangePercent === "number") {
        changes[sym] = {
          changePercent: sq.regularMarketChangePercent,
          yahooSymbol: isin || sym,
          marketTime: sq.marketTime,
          source: "scalable",
        };
      }
    }
  }

  const yahooNeeded = symbols.filter((s) => !changes[s]);
  if (yahooNeeded.length === 0) {
    return { changes };
  }

  const resolved = await Promise.all(
    yahooNeeded.map(async (s) => [s, ISIN_PATTERN.test(s) ? await resolveYahooSymbol(s) : s] as const),
  );
  const yahooSymbols = Array.from(new Set(resolved.map(([, y]) => y).filter((y): y is string => !!y)));
  if (yahooSymbols.length === 0) {
    return { changes };
  }

  try {
    const results = await yf.quote(yahooSymbols);
    const list = (Array.isArray(results) ? results : [results]) as Array<{
      symbol?: string;
      regularMarketChangePercent?: number;
      regularMarketTime?: Date | string | number;
    }>;
    const bySymbol = new Map(list.filter((q) => q?.symbol).map((q) => [q.symbol as string, q]));

    for (const [original, yahooSymbol] of resolved) {
      const q = yahooSymbol ? bySymbol.get(yahooSymbol) : undefined;
      if (q && typeof q.regularMarketChangePercent === "number") {
        changes[original] = {
          changePercent: q.regularMarketChangePercent,
          yahooSymbol: yahooSymbol as string,
          marketTime: q.regularMarketTime ? new Date(q.regularMarketTime).toISOString() : undefined,
          source: "yahoo",
        };
      }
    }
    return { changes };
  } catch (error: unknown) {
    console.error("Error in getDailyChanges:", error instanceof Error ? error.message : String(error));
    if (Object.keys(changes).length > 0) {
      return { changes };
    }
    throw new HttpsError("unavailable", "Variazioni giornaliere non disponibili");
  }
});

/**
 * Chiusure settimanali o giornaliere: storico del portafoglio, rendimento per periodo e grafico del titolo.
 * Accetta ticker, ISIN (tradotti nel simbolo Yahoo) e cambi ("USDEUR=X"). Prezzi in pence convertiti in sterline.
 */
export const getWeeklyCloses = onCall(async (request: CallableRequest<{ symbols?: string[]; from?: string; interval?: "1d" | "1wk" }>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
  const symbols = Array.from(new Set((request.data.symbols ?? []).filter((s) => typeof s === "string" && s.length <= 20))).slice(0, 40);
  const from = request.data.from ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || symbols.length === 0) {
    throw new HttpsError("invalid-argument", "Servono simboli e una data di inizio (AAAA-MM-GG).");
  }
  // Al massimo dieci anni indietro con il settimanale, poco più di un anno con il giornaliero
  const daily = request.data.interval === "1d";
  const interval: "1d" | "1wk" = daily ? "1d" : "1wk";
  const minFrom = new Date();
  if (daily) minFrom.setUTCDate(minFrom.getUTCDate() - 400);
  else minFrom.setUTCFullYear(minFrom.getUTCFullYear() - 10);
  const period1 = from < minFrom.toISOString().slice(0, 10) ? minFrom.toISOString().slice(0, 10) : from;

  const db = getFirestore();
  await enforceRateLimit(db, userId, "getWeeklyCloses", { windowMs: 60_000, maxInWindow: 30 });
  const symbolToIsin = await resolveSymbolToIsinMap(userId, db, symbols);
  const scalableSession = symbolToIsin.size > 0 ?
    await resolveScalableSessionContext(userId, db).catch(() => null) :
    null;

  const series: Record<string, { currency: string | null; source?: "scalable" | "yahoo"; points: { date: string; close: number }[] }> = {};
  await Promise.all(symbols.map(async (sym) => {
    try {
      const candidateIsin = symbolToIsin.get(sym);
      if (scalableSession && candidateIsin) {
        const scSeries = await fetchScalableIsinSeries(userId, db, candidateIsin, period1, interval, scalableSession);
        if (scSeries && scSeries.points.length > 0) {
          series[sym] = { ...scSeries, source: "scalable" };
          return;
        }
      }
      const yahooSymbol = ISIN_PATTERN.test(sym.toUpperCase()) ?
        await resolveYahooSymbol(sym.toUpperCase()) :
        sym;
      if (!yahooSymbol) return;
      // chart() con la data di fine esplicita: historical() la passa vuota e chart() rifiuta le opzioni
      const result = await yf.chart(yahooSymbol, { period1, period2: new Date(), interval });
      const rows = result?.quotes ?? [];
      const currency: string | null = sym.endsWith("=X") ? "EUR" : (result?.meta?.currency ?? null);
      const pence = currency === "GBp" || currency === "GBX";
      series[sym] = {
        currency: pence ? "GBP" : currency ? currency.toUpperCase() : null,
        source: "yahoo",
        points: rows.flatMap((r) => (typeof r.close === "number" && r.close > 0 ?
          [{ date: new Date(r.date).toISOString().slice(0, 10), close: pence ? r.close / 100 : r.close }] :
          [])),
      };
    } catch (err) {
      console.warn(`Weekly closes failed for ${sym}:`, err instanceof Error ? err.message : String(err));
    }
  }));
  return { series };
});

type CandleRangeKey = "1G" | "1S" | "1M" | "YTD" | "1A" | "MAX";

const CANDLE_RANGE_TO_SCALABLE_TF: Record<CandleRangeKey, ScalableCandlestickTimeFrame> = {
  "1G": "INTRADAY",
  "1S": "ONE_WEEK",
  "1M": "ONE_MONTH",
  "YTD": "YEAR_TO_DATE",
  "1A": "ONE_YEAR",
  "MAX": "MAX",
};

/**
 * Recupera candele OHLC per un titolo: prova prima Scalable (`candlesticksTimeSeries`),
 * poi ripiega su Yahoo Finance (`yf.chart`) se Scalable non è collegato o non copre il titolo.
 */
export const getAssetCandlesticks = onCall(
  async (
    request: CallableRequest<{
      symbol?: string;
      isin?: string;
      range?: CandleRangeKey;
      quoteSource?: ScalableQuoteSource;
    }>,
  ) => {
    const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
    const rawSymbol = typeof request.data?.symbol === "string" ? request.data.symbol.trim() : "";
    const rawIsin = typeof request.data?.isin === "string" ? request.data.isin.trim().toUpperCase() : "";
    let candidateIsin = ISIN_PATTERN.test(rawIsin) ?
      rawIsin :
      (ISIN_PATTERN.test(rawSymbol.toUpperCase()) ? rawSymbol.toUpperCase() : "");

    if (!rawSymbol && !candidateIsin) {
      throw new HttpsError("invalid-argument", "Parametro 'symbol' o 'isin' obbligatorio.");
    }
    if (rawSymbol.length > 24) {
      throw new HttpsError("invalid-argument", "Simbolo non valido.");
    }

    const rangeRaw = request.data?.range || "1M";
    const range: CandleRangeKey = rangeRaw in CANDLE_RANGE_TO_SCALABLE_TF ? rangeRaw : "1M";
    const db = getFirestore();
    await enforceRateLimit(db, userId, "getAssetCandlesticks", { windowMs: 60_000, maxInWindow: 40 });
    const rawSource = String(request.data?.quoteSource || "").toUpperCase();
    const quoteSource: ScalableQuoteSource =
      rawSource === "CONSOLIDATED" || rawSource === "MUNC" || rawSource === "SEIX" || rawSource === "XVES" ?
        rawSource :
        await readUserScalableQuoteSource(db, userId);
    if (!candidateIsin && rawSymbol) {
      const resolved = await resolveSymbolToIsinMap(userId, db, [rawSymbol]);
      candidateIsin = resolved.get(rawSymbol) ?? "";
    }

    if (candidateIsin) {
      const tf = CANDLE_RANGE_TO_SCALABLE_TF[range];
      const scCandles = await fetchScalableCandlesticks(userId, db, candidateIsin, tf, quoteSource);
      if (scCandles && scCandles.candles.length > 0) {
        return {
          source: "scalable" as const,
          quoteSource: scCandles.quoteSource,
          currency: scCandles.currency,
          candles: scCandles.candles,
        };
      }
    }

    const lookupTarget = rawSymbol || candidateIsin;
    const yahooSymbol = ISIN_PATTERN.test(lookupTarget.toUpperCase()) ?
      await resolveYahooSymbol(lookupTarget.toUpperCase()) :
      lookupTarget;
    if (!yahooSymbol) {
      return { source: null, quoteSource: null, currency: null, candles: [] };
    }

    const now = new Date();
    const start = new Date(now);
    let interval: "15m" | "1d" | "1wk" = "1d";
    if (range === "1G") {
      start.setUTCDate(start.getUTCDate() - 2);
      interval = "15m";
    } else if (range === "1S") {
      start.setUTCDate(start.getUTCDate() - 10);
    } else if (range === "1M") {
      start.setUTCDate(start.getUTCDate() - 35);
    } else if (range === "YTD") {
      start.setUTCMonth(0, 1);
    } else if (range === "1A") {
      start.setUTCFullYear(start.getUTCFullYear() - 1);
    } else {
      start.setUTCFullYear(start.getUTCFullYear() - 5);
      interval = "1wk";
    }

    try {
      const result = await yf.chart(yahooSymbol, {
        period1: start.toISOString().slice(0, 10),
        period2: now,
        interval,
      });
      const rows = result?.quotes ?? [];
      const rawCurrency: string | null = result?.meta?.currency ?? null;
      const pence = rawCurrency === "GBp" || rawCurrency === "GBX";
      const scale = pence ? 0.01 : 1;
      const currency = pence ? "GBP" : rawCurrency ? rawCurrency.toUpperCase() : null;

      let candles = rows.flatMap((r) => {
        if (
          typeof r.open !== "number" || r.open <= 0 ||
          typeof r.high !== "number" || r.high <= 0 ||
          typeof r.low !== "number" || r.low <= 0 ||
          typeof r.close !== "number" || r.close <= 0
        ) {
          return [];
        }
        const open = r.open * scale;
        const close = r.close * scale;
        const high = Math.max(r.high * scale, open, close);
        const low = Math.min(r.low * scale, open, close);
        const iso = new Date(r.date).toISOString();
        return [{ time: iso, endTime: iso, open, high, low, close }];
      });

      if (range === "1G" && candles.length > 0) {
        const latestDay = candles[candles.length - 1].time.slice(0, 10);
        const sameDay = candles.filter((c) => c.time.slice(0, 10) === latestDay);
        if (sameDay.length >= 2) candles = sameDay;
      }

      return {
        source: candles.length > 0 ? ("yahoo" as const) : null,
        quoteSource: null,
        currency,
        candles,
      };
    } catch (err) {
      console.warn(
        `[getAssetCandlesticks] Yahoo fallback failed for ${yahooSymbol}:`,
        err instanceof Error ? err.message : String(err),
      );
      return { source: null, quoteSource: null, currency: null, candles: [] };
    }
  },
);
