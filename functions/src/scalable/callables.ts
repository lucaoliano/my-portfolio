import { getFirestore } from "firebase-admin/firestore";
import { onCall, HttpsError, CallableRequest } from "firebase-functions/v2/https";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { assertAuthorizedRequest, enforceRateLimit } from "../authGuard.js";
import { readScalableConfig } from "../scalableVault.js";
import {
  BROKER_CHART_QUERY,
  BROKER_CRYPTO_PRICE_ALERTS_QUERY,
  BROKER_PORTFOLIO_CHART_QUERY,
  BROKER_PRICE_ALERTS_QUERY,
  BROKER_SAVINGS_PLANS_QUERY,
  BROKER_SAVINGS_PLAN_EX_ANTE_COSTS_QUERY,
  BROKER_SECURITY_NEWS_QUERY,
  BROKER_WATCHLIST_QUERY,
} from "../scalableQueries.js";
import { PERFORMANCE_MATRIX_QUERY, parsePerformanceMatrix } from "../scalableInsights.js";
import {
  DEFAULT_SCALABLE_MCP_URL,
  isEmulatorEnv,
  isDemoToken,
  isLegacyMcpEnabled,
  sanitizeErrorForClient,
  SCALABLE_ISIN_PATTERN,
} from "./config.js";
import {
  ForceRefreshData,
  ScalableTransactionPayload,
  ScalableWatchlistItemPayload,
  ScalableSavingsPlanPayload,
  ScalablePriceAlertPayload,
  ScalableTaxReportPayload,
} from "./types.js";
import { executeScalableGraphQL } from "./client.js";
import { resolveScalableSessionContext, runInSession } from "./account.js";
import { readUserScalableQuoteSource } from "./quotes.js";
import {
  calculateTaxReportFromTransactions,
  parseSavingsPlansFromBrokerData,
  parsePriceAlertsFromBrokerData,
  parseWatchlistFromBrokerData,
} from "./parsers.js";
import {
  createMcpClient,
  getDemoScalableSavingsPlans,
  getDemoScalablePriceAlerts,
  getDemoScalableTaxReport,
} from "./legacyMcp.js";

/**
 * Recupera la serie storica nativa di un ISIN da Scalable (`timeSeriesBySecurity`).
 */
export const getScalableChart = onCall(
  async (
    request: CallableRequest<{
      isin?: string;
      timeFrames?: string[];
      portfolio?: boolean;
    }>,
  ) => {
    const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
    const db = getFirestore();
    await enforceRateLimit(db, userId, "getScalableChart", { windowMs: 60_000, maxInWindow: 30 });
    const session = await resolveScalableSessionContext(userId, db);
    if (!session) {
      return { series: null, portfolioSeries: null };
    }

    if (request.data?.portfolio) {
      try {
        const res = await executeScalableGraphQL(
          BROKER_PORTFOLIO_CHART_QUERY,
          { accountId: session.accountId, portfolioId: session.portfolioId },
          "BrokerPortfolioChart",
          session.keyPair,
          session.accessToken,
          session.refreshToken,
          userId,
          db,
          session.idToken,
          session.sessionId,
        );
        const portfolioSeries = res.data?.account?.brokerPortfolio?.timeseries || [];
        if (portfolioSeries.length > 0) {
          await db.doc(`portfolios/${userId}/settings/scalable_portfolio_chart`).set(
            {
              portfolioId: session.portfolioId,
              series: portfolioSeries,
              updatedAt: new Date().toISOString(),
            },
            { merge: true },
          ).catch(() => {});
        }
        return { portfolioSeries };
      } catch (err) {
        console.warn("[getScalableChart] Portfolio chart failed:", err);
        return { portfolioSeries: null };
      }
    }

    const isin = (request.data?.isin || "").trim().toUpperCase();
    if (!SCALABLE_ISIN_PATTERN.test(isin)) {
      return { series: null };
    }
    const allowedTimeframes = new Set([
      "ONE_DAY",
      "ONE_WEEK",
      "ONE_MONTH",
      "THREE_MONTHS",
      "SIX_MONTHS",
      "YEAR_TO_DATE",
      "ONE_YEAR",
      "MAX",
    ]);
    const requestedFrames = (request.data?.timeFrames || ["ONE_YEAR"])
      .filter((tf) => allowedTimeframes.has(tf));
    const timeFrames = requestedFrames.length > 0 ? requestedFrames : ["ONE_YEAR"];

    try {
      const res = await executeScalableGraphQL(
        BROKER_CHART_QUERY,
        { isin, timeFrames, includeYearToDate: true },
        "BrokerChart",
        session.keyPair,
        session.accessToken,
        session.refreshToken,
        userId,
        db,
        session.idToken,
        session.sessionId,
      );
      return { series: res.data?.timeSeriesBySecurity || [] };
    } catch (err) {
      console.warn(`[getScalableChart] Failed for ${isin}:`, err);
      return { series: null };
    }
  },
);

/**
 * Callable Function to fetch Scalable Capital savings plans on-demand.
 */
export const getScalableSavingsPlans = onCall(async (request: CallableRequest<ForceRefreshData>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
  const db = getFirestore();
  await enforceRateLimit(db, userId, "getScalableSavingsPlans", { windowMs: 60_000, maxInWindow: 30 });

  const configSnap = await readScalableConfig(db, userId);
  if (!configSnap.exists) {
    throw new HttpsError("failed-precondition", "Integrazione Scalable non configurata.");
  }
  const config = configSnap.data();
  if (!config || !config.apiToken) {
    throw new HttpsError("failed-precondition", "Token Scalable mancante.");
  }

  const apiToken = config.apiToken as string;
  const isDemo = isDemoToken(apiToken);
  if (isDemo) {
    if (!isEmulatorEnv()) {
      throw new HttpsError("failed-precondition", "Modalità demo disponibile solo in sviluppo.");
    }
    const plans = getDemoScalableSavingsPlans();
    const totalMonthlyAmount = plans.reduce((s, p) => s + p.amount, 0);
    return { success: true, plans, totalMonthlyAmount };
  }

  if (config.dpopPrivateKey && config.dpopPublicKeyJwk) {
    const spDocRef = db.doc(`portfolios/${userId}/settings/scalable_savings_plans`);
    if (!request.data?.forceRefresh) {
      const spSnap = await spDocRef.get();
      if (spSnap.exists) {
        const data = spSnap.data() as { plans: ScalableSavingsPlanPayload[]; totalMonthlyAmount: number };
        return { success: true, plans: data.plans || [], totalMonthlyAmount: data.totalMonthlyAmount || 0 };
      }
    }

    try {
      const session = await resolveScalableSessionContext(userId, db);
      if (!session) throw new Error("Sessione Scalable non disponibile.");
      const res = await executeScalableGraphQL(
        BROKER_SAVINGS_PLANS_QUERY,
        { accountId: session.accountId, portfolioId: session.portfolioId },
        "BrokerSavingsPlans",
        session.keyPair,
        session.accessToken,
        session.refreshToken,
        userId,
        db,
        session.idToken,
        session.sessionId,
      );
      const plans = parseSavingsPlansFromBrokerData(res.data?.account?.brokerPortfolio);
      const totalMonthlyAmount = plans.filter((p) => p.status === "ACTIVE").reduce((s, p) => s + p.amount, 0);
      await spDocRef.set({ plans, totalMonthlyAmount, updatedAt: new Date().toISOString() }, { merge: true });
      return { success: true, plans, totalMonthlyAmount };
    } catch (e) {
      throw new HttpsError(
        "unavailable",
        sanitizeErrorForClient(e, "Errore nel recupero dei piani PAC."),
      );
    }
  }

  if (!isLegacyMcpEnabled()) {
    throw new HttpsError(
      "failed-precondition",
      "La sessione non usa il flusso ufficiale DPoP. Scollega e ricollega il conto Scalable.",
    );
  }

  // Live MCP call
  const serverUrl = (config.serverUrl as string) || DEFAULT_SCALABLE_MCP_URL;
  let client: Client | null = null;
  try {
    client = await createMcpClient(serverUrl, apiToken);
    const spRes = await client.callTool({ name: "get_savings_plans", arguments: {} });
    const content = Array.isArray(spRes.content) ? spRes.content : [];
    let plans: ScalableSavingsPlanPayload[] = [];
    if (content.length > 0) {
      const first = content[0] as { type: string; text?: string };
      if (first.type === "text" && first.text) {
        const parsed = JSON.parse(first.text);
        const list = Array.isArray(parsed) ? parsed : (parsed.savingsPlans || parsed.plans || parsed.data || []);
        plans = list.map((item: Record<string, unknown>, index: number) => ({
          id: (item.id || item.planId || `sc_sp_${index}`) as string,
          symbol: (item.symbol || item.ticker || item.isin || "UNKNOWN") as string,
          name: (item.name || item.title || item.symbol || "Piano Scalable") as string,
          amount: Number(item.amount || item.periodicAmount || 0),
          frequency: "monthly",
          dayOfMonth: Number(item.dayOfMonth || 2),
          nextExecutionDate: (item.nextExecutionDate || item.nextDate || "") as string,
          status: String(item.status || "ACTIVE").toUpperCase() === "PAUSED" ? "PAUSED" : "ACTIVE",
          targetAllocationPercent: item.targetAllocationPercent ? Number(item.targetAllocationPercent) : undefined,
        }));
      }
    }
    const totalMonthlyAmount = plans.filter((p) => p.status === "ACTIVE").reduce((s, p) => s + p.amount, 0);

    const spDocRef = db.doc(`portfolios/${userId}/settings/scalable_savings_plans`);
    await spDocRef.set({
      plans,
      totalMonthlyAmount,
      updatedAt: new Date().toISOString(),
    }, { merge: true });

    return { success: true, plans, totalMonthlyAmount };
  } catch (err: unknown) {
    const e = err as Error;
    throw new HttpsError("unavailable", `Errore nel recupero dei piani PAC: ${e.message}`);
  } finally {
    if (client) {
      try {
        await client.close();
      } catch (c) {
        console.warn("Error closing client:", c);
      }
    }
  }
});

/**
 * Callable Function to fetch Scalable Capital price alerts on-demand.
 */
export const getScalablePriceAlerts = onCall(async (request: CallableRequest<ForceRefreshData>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
  const db = getFirestore();
  await enforceRateLimit(db, userId, "getScalablePriceAlerts", { windowMs: 60_000, maxInWindow: 30 });

  const configSnap = await readScalableConfig(db, userId);
  if (!configSnap.exists) {
    throw new HttpsError("failed-precondition", "Integrazione Scalable non configurata.");
  }
  const config = configSnap.data();
  if (!config || !config.apiToken) {
    throw new HttpsError("failed-precondition", "Token Scalable mancante.");
  }

  const apiToken = config.apiToken as string;
  const isDemo = isDemoToken(apiToken);
  if (isDemo) {
    if (!isEmulatorEnv()) {
      throw new HttpsError("failed-precondition", "Modalità demo disponibile solo in sviluppo.");
    }
    const alerts = getDemoScalablePriceAlerts();
    return { success: true, alerts };
  }

  if (config.dpopPrivateKey && config.dpopPublicKeyJwk) {
    const alertsDocRef = db.doc(`portfolios/${userId}/settings/scalable_price_alerts`);
    // Di default su chiamata on-demand aggiorna direttamente da Scalable (a meno che forceRefresh === false)
    const forceRefresh = request.data?.forceRefresh !== false;
    if (!forceRefresh) {
      const alertsSnap = await alertsDocRef.get();
      if (alertsSnap.exists) {
        const data = alertsSnap.data() as { alerts: ScalablePriceAlertPayload[] };
        return { success: true, alerts: data.alerts || [] };
      }
    }

    try {
      const session = await resolveScalableSessionContext(userId, db);
      if (!session) throw new Error("Sessione Scalable non disponibile.");
      const secRes = await executeScalableGraphQL(
        BROKER_PRICE_ALERTS_QUERY,
        { accountId: session.accountId, portfolioId: session.portfolioId, activeOnly: false },
        "BrokerPriceAlerts",
        session.keyPair,
        session.accessToken,
        session.refreshToken,
        userId,
        db,
        session.idToken,
        session.sessionId,
      );
      const cryptoRes = await executeScalableGraphQL(
        BROKER_CRYPTO_PRICE_ALERTS_QUERY,
        { accountId: session.accountId, portfolioId: session.portfolioId },
        "BrokerCryptoPriceAlerts",
        session.keyPair,
        secRes.currentAccessToken,
        secRes.currentRefreshToken,
        userId,
        db,
        secRes.currentIdToken,
        secRes.currentSessionId,
      ).catch(() => null);
      const alerts = parsePriceAlertsFromBrokerData(secRes.data, cryptoRes?.data);
      await alertsDocRef.set({ alerts, updatedAt: new Date().toISOString() }, { merge: true });
      return { success: true, alerts };
    } catch (e) {
      throw new HttpsError(
        "unavailable",
        sanitizeErrorForClient(e, "Errore nel recupero dei price alert."),
      );
    }
  }

  if (!isLegacyMcpEnabled()) {
    throw new HttpsError(
      "failed-precondition",
      "La sessione non usa il flusso ufficiale DPoP. Scollega e ricollega il conto Scalable.",
    );
  }

  // Live MCP call
  const serverUrl = (config.serverUrl as string) || DEFAULT_SCALABLE_MCP_URL;
  let client: Client | null = null;
  try {
    client = await createMcpClient(serverUrl, apiToken);
    const alertRes = await client.callTool({ name: "get_price_alerts", arguments: {} });
    const content = Array.isArray(alertRes.content) ? alertRes.content : [];
    let alerts: ScalablePriceAlertPayload[] = [];
    if (content.length > 0) {
      const first = content[0] as { type: string; text?: string };
      if (first.type === "text" && first.text) {
        const parsed = JSON.parse(first.text);
        const list = Array.isArray(parsed) ? parsed : (parsed.priceAlerts || parsed.alerts || parsed.data || []);
        alerts = list.map((item: Record<string, unknown>, index: number) => ({
          id: (item.id || item.alertId || `sc_alert_${index}`) as string,
          symbol: (item.symbol || item.ticker || item.isin || "UNKNOWN") as string,
          name: (item.name || item.title || item.symbol || "Alert Scalable") as string,
          targetPrice: Number(item.targetPrice || item.price || item.threshold || 0),
          direction: String(item.direction || item.condition || "BELOW").toUpperCase().includes("ABOVE") ? "ABOVE" : "BELOW",
          currentPriceAtCreation: item.currentPriceAtCreation ? Number(item.currentPriceAtCreation) : undefined,
          status: String(item.status || "ACTIVE").toUpperCase() === "TRIGGERED" ? "TRIGGERED" : "ACTIVE",
          createdAt: (item.createdAt || item.date || new Date().toISOString()) as string,
          triggeredAt: item.triggeredAt ? (item.triggeredAt as string) : undefined,
          note: item.note ? (item.note as string) : undefined,
        }));
      }
    }

    const alertsDocRef = db.doc(`portfolios/${userId}/settings/scalable_price_alerts`);
    await alertsDocRef.set({
      alerts,
      updatedAt: new Date().toISOString(),
    }, { merge: true });

    return { success: true, alerts };
  } catch (err: unknown) {
    const e = err as Error;
    throw new HttpsError("unavailable", `Errore nel recupero dei price alert: ${e.message}`);
  } finally {
    if (client) {
      try {
        await client.close();
      } catch (c) {
        console.warn("Error closing client:", c);
      }
    }
  }
});

/**
 * Callable Function to fetch Scalable Capital tax report on-demand.
 */
export const getScalableTaxReport = onCall(async (request: CallableRequest) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
  const db = getFirestore();

  const configSnap = await readScalableConfig(db, userId);
  if (!configSnap.exists) {
    throw new HttpsError("failed-precondition", "Integrazione Scalable non configurata.");
  }
  const config = configSnap.data();
  if (!config || !config.apiToken) {
    throw new HttpsError("failed-precondition", "Token Scalable mancante.");
  }

  const apiToken = config.apiToken as string;
  const isDemo = isDemoToken(apiToken);
  if (isDemo) {
    if (!isEmulatorEnv()) {
      throw new HttpsError("failed-precondition", "Modalità demo disponibile solo in sviluppo.");
    }
    const report = getDemoScalableTaxReport();
    return { success: true, report };
  }

  const taxDocRef = db.doc(`portfolios/${userId}/settings/scalable_tax_report`);
  const taxSnap = await taxDocRef.get();

  if (config.dpopPrivateKey && config.dpopPublicKeyJwk) {
    const txSnap = await db.collection(`portfolios/${userId}/transactions`)
      .where("source", "==", "scalable_mcp")
      .get();
    const txs: ScalableTransactionPayload[] = txSnap.docs.map((d) => {
      const val = d.data();
      return {
        id: d.id,
        symbol: val.symbol,
        name: val.name,
        quantity: val.quantity,
        price: val.purchasePrice,
        date: val.date,
        type: val.type,
        category: val.category,
        isin: val.isin,
        fee: val.fee,
      };
    });

    const report = calculateTaxReportFromTransactions(txs);
    await taxDocRef.set(report, { merge: true });
    return { success: true, report };
  }

  if (!isLegacyMcpEnabled()) {
    if (taxSnap.exists) {
      return { success: true, report: taxSnap.data() as ScalableTaxReportPayload };
    }
    throw new HttpsError(
      "failed-precondition",
      "La sessione non usa il flusso ufficiale DPoP. Scollega e ricollega il conto Scalable.",
    );
  }

  // Live MCP call
  const serverUrl = (config.serverUrl as string) || DEFAULT_SCALABLE_MCP_URL;
  let client: Client | null = null;
  try {
    client = await createMcpClient(serverUrl, apiToken);
    const toolsResult = await client.listTools();
    const toolNames = toolsResult.tools.map((t) => t.name);

    if (
      toolNames.includes("get_tax_losses") ||
      toolNames.includes("get_tax_overview") ||
      toolNames.includes("get_tax_report") ||
      toolNames.includes("tax_losses")
    ) {
      const taxTool = toolNames.find((n) =>
        ["get_tax_losses", "get_tax_overview", "get_tax_report", "tax_losses"].includes(n),
      )!;
      const taxRes = await client.callTool({ name: taxTool, arguments: {} });
      const taxContent = Array.isArray(taxRes.content) ? taxRes.content : [];
      if (taxContent.length > 0) {
        const first = taxContent[0] as { type: string; text?: string };
        if (first.type === "text" && first.text) {
          const parsed = JSON.parse(first.text);
          const totalActiveLosses = Number(
            parsed.totalActiveLosses || parsed.totalLosses || parsed.minusvalenze || 0,
          );
          const potentialTaxSavings = Number(
            parsed.potentialTaxSavings || Math.round(totalActiveLosses * 0.26 * 100) / 100,
          );
          const report: ScalableTaxReportPayload = {
            totalActiveLosses,
            potentialTaxSavings,
            lossesExpiringThisYear: Number(parsed.lossesExpiringThisYear || 0),
            realizedGainsCurrentYear: Number(parsed.realizedGainsCurrentYear || 0),
            realizedLossesCurrentYear: Number(parsed.realizedLossesCurrentYear || 0),
            netRealizedCurrentYear: Number(parsed.netRealizedCurrentYear || 0),
            buckets: Array.isArray(parsed.buckets) ? parsed.buckets : [],
            realizedTrades: Array.isArray(parsed.realizedTrades) ? parsed.realizedTrades : [],
            lastCalculatedAt: new Date().toISOString(),
            source: "mcp",
          };

          await taxDocRef.set(report, { merge: true });
          return { success: true, report };
        }
      }
    }

    if (taxSnap.exists) {
      return { success: true, report: taxSnap.data() as ScalableTaxReportPayload };
    }

    const fallbackReport: ScalableTaxReportPayload = {
      totalActiveLosses: 0,
      potentialTaxSavings: 0,
      lossesExpiringThisYear: 0,
      realizedGainsCurrentYear: 0,
      realizedLossesCurrentYear: 0,
      netRealizedCurrentYear: 0,
      buckets: [],
      realizedTrades: [],
      lastCalculatedAt: new Date().toISOString(),
      source: "calculated",
    };
    return { success: true, report: fallbackReport };
  } catch (err: unknown) {
    if (taxSnap.exists) {
      return { success: true, report: taxSnap.data() as ScalableTaxReportPayload };
    }
    throw new HttpsError("unavailable", sanitizeErrorForClient(err, "Errore nel recupero del report fiscale."));
  } finally {
    if (client) {
      try {
        await client.close();
      } catch (c) {
        console.warn("Error closing client:", c);
      }
    }
  }
});

/**
 * Recupera la Watchlist Scalable on-demand e aggiorna la cache in Firestore.
 */
export const getScalableWatchlist = onCall(async (request: CallableRequest<ForceRefreshData>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
  const db = getFirestore();
  await enforceRateLimit(db, userId, "getScalableWatchlist", { windowMs: 60_000, maxInWindow: 30 });
  const wlDocRef = db.doc(`portfolios/${userId}/settings/scalable_watchlist`);

  const forceRefresh = request.data?.forceRefresh !== false;
  if (!forceRefresh) {
    const snap = await wlDocRef.get();
    if (snap.exists) {
      const data = snap.data() as { items?: ScalableWatchlistItemPayload[] };
      return { success: true, items: data.items || [] };
    }
  }

  const session = await resolveScalableSessionContext(userId, db);
  if (!session) {
    throw new HttpsError("failed-precondition", "Integrazione Scalable non attiva.");
  }
  try {
    const res = await executeScalableGraphQL(
      BROKER_WATCHLIST_QUERY,
      {
        accountId: session.accountId,
        portfolioId: session.portfolioId,
        includeYearToDate: true,
        quoteSource: "CONSOLIDATED",
      },
      "BrokerWatchlist",
      session.keyPair,
      session.accessToken,
      session.refreshToken,
      userId,
      db,
      session.idToken,
      session.sessionId,
    );
    const items = parseWatchlistFromBrokerData(res.data);
    await wlDocRef.set({ items, updatedAt: new Date().toISOString() }, { merge: true });
    return { success: true, items };
  } catch (e) {
    console.warn("[getScalableWatchlist] Error:", e instanceof Error ? e.message : String(e));
    throw new HttpsError("unavailable", sanitizeErrorForClient(e, "Errore nel recupero della watchlist."));
  }
});

/**
 * Recupera le notizie di Scalable per un ISIN (`securityNews`).
 */
export const getScalableSecurityNews = onCall(
  async (request: CallableRequest<{ isin?: string; locale?: string }>) => {
    const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
    const isin = (request.data?.isin || "").trim().toUpperCase();
    if (!SCALABLE_ISIN_PATTERN.test(isin)) {
      return { news: null };
    }
    const db = getFirestore();
    await enforceRateLimit(db, userId, "getScalableSecurityNews", { windowMs: 60_000, maxInWindow: 30 });
    const session = await resolveScalableSessionContext(userId, db);
    if (!session) {
      return { news: null };
    }
    const rawLocale = (request.data?.locale || "en_DE").trim();
    const locale = /^[a-z]{2}_[A-Z]{2}$/.test(rawLocale) ? rawLocale : "en_DE";

    try {
      const res = await executeScalableGraphQL(
        BROKER_SECURITY_NEWS_QUERY,
        { isin, locale },
        "BrokerSecurityNews",
        session.keyPair,
        session.accessToken,
        session.refreshToken,
        userId,
        db,
        session.idToken,
        session.sessionId,
      );
      const news = res.data?.securityNews;
      if (!news) return { news: null };
      return {
        news: {
          isin: news.isin || isin,
          shortSummary: news.shortNewsSummary || null,
          longSummary: news.longNewsSummary || null,
          lastUpdated: news.lastUpdated?.time || null,
          sources: (news.sources || []).map((s) => ({
            id: s.id || "",
            headline: s.headline || "",
            sourceName: s.sourceName || "",
            publishedAt: s.publicationTime?.time || null,
          })),
        },
      };
    } catch (err) {
      console.warn(`[getScalableSecurityNews] ${isin} skipped:`, err instanceof Error ? err.message : String(err));
      return { news: null };
    }
  },
);

/**
 * Rendimenti mensili, trimestrali e annuali di un titolo. `matrix: null` = Scalable non li ha.
 */
export const getScalablePerformanceMatrix = onCall(async (request: CallableRequest<{ isin?: string }>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
  const isin = String(request.data?.isin || "").trim().toUpperCase();
  if (!SCALABLE_ISIN_PATTERN.test(isin)) {
    throw new HttpsError("invalid-argument", "ISIN non valido.");
  }
  const db = getFirestore();
  await enforceRateLimit(db, userId, "getScalablePerformanceMatrix", { windowMs: 60_000, maxInWindow: 30 });
  try {
    const session = await resolveScalableSessionContext(userId, db);
    if (!session) throw new HttpsError("failed-precondition", "Integrazione Scalable non attiva.");
    const source = await readUserScalableQuoteSource(db, userId);
    const data = await runInSession(
      session, PERFORMANCE_MATRIX_QUERY, { isin, source, granularity: null }, "BrokerPerformanceMatrix", userId, db,
    );
    return { matrix: parsePerformanceMatrix(data, isin) };
  } catch (err) {
    if (err instanceof HttpsError) throw err;
    console.warn(`[getScalablePerformanceMatrix] ${isin}:`, err instanceof Error ? err.message : String(err));
    throw new HttpsError("unavailable", sanitizeErrorForClient(err, "Rendimenti non disponibili in questo momento."));
  }
});

const SAVINGS_PLAN_FREQ_TO_GRAPHQL: Record<string, string> = {
  monthly: "MONTHLY",
  bimonthly: "BIMONTHLY",
  quarterly: "QUARTERLY",
  semiannually: "SEMIANNUALLY",
  annually: "ANNUALLY",
};

/**
 * Restituisce i costi ex-ante stimati da Scalable per un piano di accumulo (sola lettura).
 */
export const getScalableSavingsPlanCosts = onCall(
  async (
    request: CallableRequest<{ isin?: string; amount?: number; frequency?: string }>,
  ) => {
    const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
    const isin = (request.data?.isin || "").trim().toUpperCase();
    const amount = Number(request.data?.amount || 0);
    if (!SCALABLE_ISIN_PATTERN.test(isin) || !Number.isFinite(amount) || amount <= 0) {
      return { costs: null };
    }
    const db = getFirestore();
    await enforceRateLimit(db, userId, "getScalableSavingsPlanCosts", { windowMs: 60_000, maxInWindow: 30 });
    const session = await resolveScalableSessionContext(userId, db);
    if (!session) {
      return { costs: null };
    }
    const freqKey = String(request.data?.frequency || "monthly").toLowerCase();
    const frequency = SAVINGS_PLAN_FREQ_TO_GRAPHQL[freqKey] || "MONTHLY";

    try {
      const res = await executeScalableGraphQL(
        BROKER_SAVINGS_PLAN_EX_ANTE_COSTS_QUERY,
        {
          accountId: session.accountId,
          portfolioId: session.portfolioId,
          isin,
          frequency,
          amount: amount.toFixed(2),
          venue: "SEIX",
        },
        "BrokerSavingsPlanExAnteCost",
        session.keyPair,
        session.accessToken,
        session.refreshToken,
        userId,
        db,
        session.idToken,
        session.sessionId,
      );
      const raw = res.data?.account?.brokerPortfolio?.savingsPlanExAnteCosts;
      if (!raw) return { costs: null };
      const numOrNull = (v: unknown): number | null => {
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      };
      return {
        costs: {
          entryCostAmount: numOrNull(raw.entryCosts?.total?.amount),
          entryCostPercent: numOrNull(raw.entryCosts?.total?.percentage),
          ongoingProductPercent: numOrNull(raw.ongoingCosts?.productCosts?.percentage),
          ongoingServicePercent: numOrNull(raw.ongoingCosts?.serviceCosts?.percentage),
          ongoingTotalPercent: numOrNull(raw.ongoingCosts?.total?.percentage),
          exitCostAmount: numOrNull(raw.exitCosts?.total?.amount),
          fiveYearsCostAmount: numOrNull(raw.fiveYearsCosts?.amount),
          fiveYearsCostPercent: numOrNull(raw.fiveYearsCosts?.percentage),
        },
      };
    } catch (err) {
      console.warn(
        `[getScalableSavingsPlanCosts] ${isin} skipped:`,
        err instanceof Error ? err.message : String(err),
      );
      return { costs: null };
    }
  },
);
