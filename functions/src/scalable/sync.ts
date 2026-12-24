import { getFirestore, FieldValue, Firestore } from "firebase-admin/firestore";
import { onCall, HttpsError, CallableRequest } from "firebase-functions/v2/https";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { assertAuthorizedRequest, enforceRateLimit } from "../authGuard.js";
import { readScalableConfig, scalablePublicConfigRef, scalableSecretsRef } from "../scalableVault.js";
import { ScalableGraphQLResponseData } from "../scalableQueries.js";
import { RetirementAccountSummary, WealthPortfolioSummary } from "../scalableInsights.js";
import {
  DEFAULT_SCALABLE_MCP_URL,
  isEmulatorEnv,
  isDemoToken,
  isLegacyMcpEnabled,
  sanitizeErrorForClient,
  SCALABLE_ISIN_PATTERN,
} from "./config.js";
import {
  SyncPortfolioData,
  ScalableHolding,
  ScalableOvernight,
  ScalableTransactionPayload,
  ScalableCashEventPayload,
  ScalableKeyPair,
  ScalableRefreshError,
  ScalableWatchlistItemPayload,
  ScalablePortfolioGroupPayload,
  FixedTermAccountSummary,
  ScalableSyncSection,
  ScalableSessionContext,
  ScalableSavingsPlanPayload,
  ScalablePriceAlertPayload,
  ScalableTaxReportPayload,
} from "./types.js";
import { ChunkedBatchWriter } from "./batchWriter.js";
import { deriveAssetClass, scalableCategoryUpdate } from "./categories.js";
import { markScalableExpiredIfTokenUnchanged, acquireSyncLock, releaseSyncLock } from "./session.js";
import { fetchScalableSecurityQuotes } from "./quotes.js";
import { fetchScalablePortfolioViaGraphQL } from "./portfolio.js";
import {
  createMcpClient,
  getDemoScalableTransactions,
  getDemoScalableSavingsPlans,
  getDemoScalablePriceAlerts,
  getDemoScalableTaxReport,
} from "./legacyMcp.js";

import { planScalableReconcile, hasChanges, ExistingTxDoc } from "./reconcile.js";
import { computePositionMismatches, holdingsSnapshot } from "./positions.js";
import { cashConfigUpdates, holdingQuoteEntry, ScalableQuoteEntry } from "./configUpdates.js";
import { canTryQuickSync, runScalableQuickSync } from "./quickSync.js";

/**
 * Callable Function to synchronize Scalable Capital transactions & positions into Firestore.
 */
// Stessa durata del lock di sincronizzazione
export const syncScalablePortfolio = onCall({ timeoutSeconds: 90 }, async (request: CallableRequest<SyncPortfolioData>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato per sincronizzare il portafoglio.");
  return syncScalableForUser(getFirestore(), userId, request.data);
});

export async function syncScalableForUser(db: Firestore, userId: string, data: SyncPortfolioData | undefined) {
  const targetGroup = data?.targetGroup || "Scalable";

  const configDocRef = scalablePublicConfigRef(db, userId);
  const configSnap = await readScalableConfig(db, userId);

  if (!configSnap.exists) {
    throw new HttpsError("failed-precondition", "Integrazione Scalable Capital non configurata.");
  }

  const config = configSnap.data();
  if (!config || !config.apiToken) {
    throw new HttpsError("failed-precondition", "Token di accesso Scalable non presente.");
  }

  const apiToken = config.apiToken as string;
  const serverUrl = (config.serverUrl as string) || DEFAULT_SCALABLE_MCP_URL;
  const isDemo = isDemoToken(apiToken);
  if (isDemo && !isEmulatorEnv()) {
    throw new HttpsError("failed-precondition", "La modalità demo è disponibile solo in sviluppo.");
  }
  const isDpop = Boolean(!isDemo && config.dpopPrivateKey && config.dpopPublicKeyJwk);

  await enforceRateLimit(db, userId, "syncScalablePortfolio", { minIntervalMs: 3000 });
  await acquireSyncLock(db, userId);

  try {
    const requestedPortfolioId = data?.portfolioId || (config.selectedPortfolioId as string | undefined);
    let fetchedTransactions: ScalableTransactionPayload[] = [];
    let fetchedCashEvents: ScalableCashEventPayload[] = [];
    let fetchedSavingsPlans: ScalableSavingsPlanPayload[] = [];
    let fetchedPriceAlerts: ScalablePriceAlertPayload[] = [];
    let fetchedWatchlist: ScalableWatchlistItemPayload[] = [];
    let fetchedPortfolioGroups: ScalablePortfolioGroupPayload[] = [];
    let fetchedTaxReport: ScalableTaxReportPayload | null = null;
    let fetchedPortfolioSeries: NonNullable<NonNullable<ScalableGraphQLResponseData["account"]>["brokerPortfolio"]>["timeseries"] = [];
    let fetchedCryptoIsins: string[] = [];
    let fetchedCryptoCoins: Parameters<typeof holdingsSnapshot>[1] = [];
    let fetchedHoldings: ScalableHolding[] = [];
    let failedSections = new Set<ScalableSyncSection>();
    let wealthPortfolios: WealthPortfolioSummary[] = [];
    let retirementAccounts: RetirementAccountSummary[] = [];

    let cashBalance = 0;
    let resolvedPortfolioId: string | undefined;
    let availablePortfolioIds: string[] | undefined;
    let overnightInfo: ScalableOvernight | undefined;
    let fixedTermBalance: number | undefined;
    let fixedTermAccounts: FixedTermAccountSummary[] | undefined;
    let buyingPowerInfo: {
      cashAvailableToInvest?: number;
      pendingBuyOrdersAmount?: number;
      pendingSavingsPlanAmount?: number;
      estimatedTaxes?: number;
      loaned?: number;
    } | undefined;

    const scalableQuotesMap: Record<string, ScalableQuoteEntry> = {};

    let scalableSessionContext: ScalableSessionContext | undefined;

    if (isDemo) {
      fetchedTransactions = getDemoScalableTransactions();
      cashBalance = 1450.50;
      fetchedSavingsPlans = getDemoScalableSavingsPlans();
      fetchedPriceAlerts = getDemoScalablePriceAlerts();
      fetchedTaxReport = getDemoScalableTaxReport();
    } else if (config.dpopPrivateKey && config.dpopPublicKeyJwk) {
      const keyPair: ScalableKeyPair = {
        privateKey: config.dpopPrivateKey as string,
        publicJwk: config.dpopPublicKeyJwk as { kty: string; crv: string; x: string; y: string },
      };
      try {
        let tokens: Record<string, string | undefined> = {
          apiToken,
          refreshToken: config.refreshToken as string | undefined,
          idToken: config.idToken as string | undefined,
          sessionId: config.sessionId as string | undefined,
        };
        if (canTryQuickSync(config, data)) {
          const quick = await runScalableQuickSync({ db, userId, config, keyPair, portfolioId: requestedPortfolioId });
          if (quick.result) return quick.result;
          // Si prosegue con quella completa usando i token già rinnovati
          tokens = {
            apiToken: quick.session.accessToken,
            refreshToken: quick.session.refreshToken,
            idToken: quick.session.idToken,
            sessionId: quick.session.sessionId,
          };
        }
        const graphResult = await fetchScalablePortfolioViaGraphQL(
          keyPair,
          tokens.apiToken!,
          tokens.refreshToken,
          userId,
          db,
          tokens.idToken,
          tokens.sessionId,
          requestedPortfolioId,
        );
        fetchedTransactions = graphResult.transactions;
        fetchedCashEvents = graphResult.cashEvents;
        fetchedSavingsPlans = graphResult.savingsPlans;
        fetchedPriceAlerts = graphResult.priceAlerts;
        fetchedWatchlist = graphResult.watchlist;
        fetchedPortfolioGroups = graphResult.portfolioGroups;
        fetchedTaxReport = graphResult.taxReport;
        fetchedPortfolioSeries = graphResult.portfolioSeries || [];
        fetchedCryptoIsins = graphResult.cryptoIsins || [];
        fetchedCryptoCoins = graphResult.cryptoCoins;
        fetchedHoldings = graphResult.holdings;
        failedSections = new Set(graphResult.failedSections);
        wealthPortfolios = graphResult.wealthPortfolios;
        retirementAccounts = graphResult.retirementAccounts;
        cashBalance = graphResult.cashBalance;
        resolvedPortfolioId = graphResult.portfolioId;
        availablePortfolioIds = graphResult.availablePortfolioIds;
        overnightInfo = graphResult.overnight;
        fixedTermBalance = graphResult.fixedTermBalance;
        fixedTermAccounts = graphResult.fixedTermAccounts;
        buyingPowerInfo = graphResult.buyingPower;
        scalableSessionContext = {
          keyPair,
          accountId: graphResult.accountId,
          portfolioId: graphResult.portfolioId,
          accessToken: graphResult.accessToken,
          refreshToken: graphResult.refreshToken,
          idToken: graphResult.idToken,
          sessionId: graphResult.sessionId,
        };
      } catch (gErr: unknown) {
        if (gErr instanceof HttpsError && gErr.code === "aborted") throw gErr;
        const err = gErr as ScalableRefreshError;
        console.error("Scalable DPoP GraphQL sync error:", err);
        const isExplicitInvalidGrant =
        err?.isInvalidGrant === true ||
        err?.oauthError === "invalid_grant" ||
        err?.message?.toLowerCase().includes("invalid_grant");
        if (isExplicitInvalidGrant) {
          await markScalableExpiredIfTokenUnchanged(db, userId, config.refreshToken as string | undefined);
          throw new HttpsError(
            "unauthenticated",
            "Sessione Scalable Capital scaduta o revocata. Clicca su 'Disconnetti' e riconnetti il conto per aggiornare l'autorizzazione.",
          );
        }
        throw new HttpsError(
          "unavailable",
          sanitizeErrorForClient(err, "Errore durante la sincronizzazione con Scalable."),
        );
      }
    } else {
      if (!isLegacyMcpEnabled()) {
        throw new HttpsError(
          "failed-precondition",
          "La sessione non usa il flusso ufficiale DPoP. Scollega e ricollega il conto Scalable.",
        );
      }
      let client: Client | null = null;
      try {
        client = await createMcpClient(serverUrl, apiToken);
        const toolsResult = await client.listTools();
        const toolNames = toolsResult.tools.map((t) => t.name);

        if (toolNames.includes("get_transactions") || toolNames.includes("transactions")) {
          const toolName = toolNames.includes("get_transactions") ? "get_transactions" : "transactions";
          const txResult = await client.callTool({ name: toolName, arguments: {} });
          const content = Array.isArray(txResult.content) ? txResult.content : [];
          if (content.length > 0) {
            const firstContent = content[0] as { type: string; text?: string };
            if (firstContent.type === "text" && firstContent.text) {
              try {
                const parsed = JSON.parse(firstContent.text);
                const list = Array.isArray(parsed) ? parsed : (parsed.transactions || parsed.data || []);
                fetchedTransactions = list.map((item: Record<string, unknown>, index: number) => ({
                  id: (item.id || item.orderId || `sc_tx_${index}`) as string,
                  symbol: (item.symbol || item.ticker || item.isin || "UNKNOWN") as string,
                  name: (item.name || item.title || item.symbol || "Asset Scalable") as string,
                  quantity: Number(item.quantity || item.shares || 0),
                  price: Number(item.price || item.purchasePrice || item.executionPrice || 0),
                  date: (item.date || item.timestamp || new Date().toISOString()) as string,
                  type: String(item.type || item.side || "BUY").toUpperCase() === "SELL" ? "SELL" : "BUY",
                  fee: Number(item.fee || 0),
                  category: (item.category as string) || "Azioni",
                }));
              } catch (pErr) {
                console.warn("Could not parse MCP transactions JSON:", pErr);
              }
            }
          }
        }

        if (toolNames.includes("get_cash_balance") || toolNames.includes("broker_overview")) {
          const cashTool = toolNames.includes("get_cash_balance") ? "get_cash_balance" : "broker_overview";
          const cashRes = await client.callTool({ name: cashTool, arguments: {} });
          const cashContent = Array.isArray(cashRes.content) ? cashRes.content : [];
          if (cashContent.length > 0) {
            const first = cashContent[0] as { type: string; text?: string };
            if (first.type === "text" && first.text) {
              try {
                const parsed = JSON.parse(first.text);
                cashBalance = Number(parsed.cashBalance || parsed.cash || parsed.availableCash || 0);
              } catch (cErr) {
                console.warn("Could not parse MCP cash balance:", cErr);
              }
            }
          }
        }

        if (toolNames.includes("get_savings_plans") || toolNames.includes("savings_plans")) {
          const spTool = toolNames.includes("get_savings_plans") ? "get_savings_plans" : "savings_plans";
          const spRes = await client.callTool({ name: spTool, arguments: {} });
          const spContent = Array.isArray(spRes.content) ? spRes.content : [];
          if (spContent.length > 0) {
            const first = spContent[0] as { type: string; text?: string };
            if (first.type === "text" && first.text) {
              try {
                const parsed = JSON.parse(first.text);
                const list = Array.isArray(parsed) ? parsed : (parsed.savingsPlans || parsed.plans || parsed.data || []);
                fetchedSavingsPlans = list.map((item: Record<string, unknown>, index: number) => ({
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
              } catch (spErr) {
                console.warn("Could not parse MCP savings plans:", spErr);
              }
            }
          }
        }

        if (toolNames.includes("get_price_alerts") || toolNames.includes("price_alerts") || toolNames.includes("get_alerts")) {
          const alertTool = toolNames.includes("get_price_alerts") ? "get_price_alerts" : (toolNames.includes("price_alerts") ? "price_alerts" : "get_alerts");
          const alertRes = await client.callTool({ name: alertTool, arguments: {} });
          const alertContent = Array.isArray(alertRes.content) ? alertRes.content : [];
          if (alertContent.length > 0) {
            const first = alertContent[0] as { type: string; text?: string };
            if (first.type === "text" && first.text) {
              try {
                const parsed = JSON.parse(first.text);
                const list = Array.isArray(parsed) ? parsed : (parsed.priceAlerts || parsed.alerts || parsed.data || []);
                fetchedPriceAlerts = list.map((item: Record<string, unknown>, index: number) => ({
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
              } catch (aErr) {
                console.warn("Could not parse MCP price alerts:", aErr);
              }
            }
          }
        }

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
              try {
                const parsed = JSON.parse(first.text);
                const totalActiveLosses = Number(
                  parsed.totalActiveLosses || parsed.totalLosses || parsed.minusvalenze || 0,
                );
                const potentialTaxSavings = Number(
                  parsed.potentialTaxSavings || Math.round(totalActiveLosses * 0.26 * 100) / 100,
                );
                const buckets = Array.isArray(parsed.buckets) ? parsed.buckets : [];
                const realizedTrades = Array.isArray(parsed.realizedTrades) ? parsed.realizedTrades : [];
                fetchedTaxReport = {
                  totalActiveLosses,
                  potentialTaxSavings,
                  lossesExpiringThisYear: Number(parsed.lossesExpiringThisYear || 0),
                  realizedGainsCurrentYear: Number(parsed.realizedGainsCurrentYear || 0),
                  realizedLossesCurrentYear: Number(parsed.realizedLossesCurrentYear || 0),
                  netRealizedCurrentYear: Number(parsed.netRealizedCurrentYear || 0),
                  buckets,
                  realizedTrades,
                  lastCalculatedAt: new Date().toISOString(),
                  source: "mcp",
                };
              } catch (tErr) {
                console.warn("Could not parse MCP tax report:", tErr);
              }
            }
          }
        }
      } catch (err: unknown) {
        const e = err as Error;
        console.error("Scalable sync error:", e);
        let errMsg = e.message;
        if (
          errMsg.includes("Missing or invalid credentials") ||
        errMsg.includes("UNAUTHENTICATED") ||
        errMsg.includes("Token refresh fallito") ||
        errMsg.includes("invalid_grant")
        ) {
          errMsg = "Sessione Scalable Capital scaduta. Tocca 'Disconnetti' e riconnetti il conto per aggiornare l'autorizzazione.";
        }
        throw new HttpsError("unavailable", `Errore durante la sincronizzazione con Scalable: ${errMsg}`);
      } finally {
        if (client) {
          try {
            await client.close();
          } catch (e) {
            console.warn("Error closing client:", e);
          }
        }
      }
    }

    // 2. Riconciliazione dei movimenti: piano calcolato a parte, poi scritture a blocchi
    const txCollectionRef = db.collection(`portfolios/${userId}/transactions`);
    const allTxSnap = await txCollectionRef.get();
    const existingDocs: ExistingTxDoc[] = allTxSnap.docs.map((d) => ({
      ...(d.data() as Omit<ExistingTxDoc, "id">),
      id: d.id,
    }));

    // Schede dei titoli lette una volta sola
    const assetsSnap = await db.collection(`portfolios/${userId}/assets`).get();
    const existingAssets = new Map<string, FirebaseFirestore.DocumentData>(assetsSnap.docs.map((d) => [d.id, d.data()]));
    const holdingSymbols = new Set(fetchedHoldings.map((h) => h.isin));

    const batch = new ChunkedBatchWriter(db);
    const nowSyncIso = new Date().toISOString();
    /** Scrive la scheda solo se cambia qualcosa oltre alla data di sincronizzazione. */
    const writeAsset = async (id: string, fields: Record<string, unknown>) => {
      const current = existingAssets.get(id);
      if (!hasChanges(current, fields)) return;
      existingAssets.set(id, { ...current, ...fields });
      await batch.set(db.doc(`portfolios/${userId}/assets/${id}`), fields, { merge: true });
    };

    for (const h of fetchedHoldings) {
      const derivedClass = deriveAssetClass(h.instrumentType, h.name);
      await writeAsset(h.isin, {
        symbol: h.isin,
        name: h.name,
        scalableInstrumentType: h.instrumentType,
        scalableAssetClass: derivedClass,
        ...scalableCategoryUpdate(existingAssets.get(h.isin), derivedClass),
        currentPrice: h.currentPrice,
        regularMarketPrice: h.currentPrice,
        averagePrice: h.averagePrice,
        valuation: h.valuation,
        quantity: h.quantity,
        currency: h.currency || "EUR",
        source: "scalable",
        lastSyncedAt: nowSyncIso,
      });
      if (h.currentPrice > 0) scalableQuotesMap[h.isin] = holdingQuoteEntry(h, nowSyncIso);
    }

    const syncNativeGroups = config.syncPortfolioGroups === true && fetchedPortfolioGroups.length > 0;
    const isinToNativeGroups = new Map<string, string[]>();
    if (syncNativeGroups) {
      for (const grp of fetchedPortfolioGroups) {
        for (const isin of grp.isins) {
          const list = isinToNativeGroups.get(isin) || [];
          if (!list.includes(grp.name)) list.push(grp.name);
          isinToNativeGroups.set(isin, list);
        }
      }
    }

    const transactionsOk = !failedSections.has("transactions");
    const plan = planScalableReconcile({
      items: fetchedTransactions,
      existingDocs,
      assets: existingAssets,
      portfolioId: resolvedPortfolioId,
      targetGroup,
      nativeGroups: syncNativeGroups ? isinToNativeGroups : null,
      removeSynthetic: isDpop && transactionsOk,
      heldQuantities: new Map(fetchedHoldings.map((h) => [h.isin, h.quantity])),
      nowIso: nowSyncIso,
    });
    for (const { id, data: fields } of plan.updates) await batch.update(txCollectionRef.doc(id), fields);
    for (const { id, data: fields } of plan.creates) await batch.set(txCollectionRef.doc(id), fields, { merge: true });
    // Cancellazioni per ultime: se un blocco non va a buon fine resta un doppione, non un buco
    for (const id of plan.deletes) await batch.delete(txCollectionRef.doc(id));

    for (const item of fetchedTransactions) {
      if (item.quantity <= 0 || item.price <= 0 || holdingSymbols.has(item.symbol)) continue;
      const update = scalableCategoryUpdate(existingAssets.get(item.symbol), deriveAssetClass(item.category, item.name));
      if ("category" in update) {
        await writeAsset(item.symbol, { symbol: item.symbol, name: item.name, currency: item.currency || "EUR", ...update });
      }
    }

    // Fetch Scalable quotes also for non-held ISINs present in user's portfolio
    if (scalableSessionContext) {
      const netQtyBySymbol = new Map<string, number>();
      for (const d of plan.resultingDocs) {
        const sym = d.symbol || d.isin;
        if (!sym) continue;
        const qty = Number(d.quantity || 0);
        const isSell = (d.type || "BUY").toUpperCase() === "SELL";
        netQtyBySymbol.set(sym, (netQtyBySymbol.get(sym) || 0) + (isSell ? -qty : qty));
      }
      const candidateIsins = new Set<string>(fetchedCryptoIsins.filter((i) => !scalableQuotesMap[i]));
      for (const d of plan.resultingDocs) {
        const sym = d.symbol || d.isin || "";
        if ((netQtyBySymbol.get(sym) || 0) <= 0.000001) continue;
        const assetIsin = d.symbol ? (existingAssets.get(d.symbol)?.isin as string | undefined) : undefined;
        const isin = d.isin || assetIsin || (SCALABLE_ISIN_PATTERN.test(sym) ? sym : undefined);
        if (isin && SCALABLE_ISIN_PATTERN.test(isin) && !scalableQuotesMap[isin]) {
          candidateIsins.add(isin);
        }
      }
      if (candidateIsins.size > 0) {
        const extraQuotes = await fetchScalableSecurityQuotes(
          userId,
          db,
          Array.from(candidateIsins),
          scalableSessionContext,
        );
        const nowIso = new Date().toISOString();
        for (const [isin, q] of Object.entries(extraQuotes)) {
          if (!scalableQuotesMap[isin]) {
            scalableQuotesMap[isin] = {
              symbol: isin,
              shortName: q.shortName,
              longName: q.longName,
              regularMarketPrice: q.regularMarketPrice,
              hasDailyChange: q.regularMarketChangePercent !== undefined,
              ...(q.regularMarketChangePercent !== undefined ? { regularMarketChangePercent: q.regularMarketChangePercent } : {}),
              ...(q.regularMarketChange !== undefined ? { regularMarketChange: q.regularMarketChange } : {}),
              ytdChangePercent: q.ytdChangePercent ?? null,
              isOutdated: q.isOutdated === true,
              ...(q.marketTime ? { marketTime: q.marketTime } : {}),
              currency: q.currency,
              valuation: 0,
              updatedAt: nowIso,
            };
          }
        }
      }
    }

    // Cross-reference Scalable quotes with all user's portfolio symbols (tickers & ISINs)
    for (const d of [...plan.resultingDocs, ...fetchedTransactions]) {
      const isin = d.isin;
      const sym = d.symbol;
      if (sym && isin && scalableQuotesMap[isin] && !scalableQuotesMap[sym]) {
        const q = scalableQuotesMap[isin];
        scalableQuotesMap[sym] = {
          ...q,
          symbol: sym,
        };
        await writeAsset(sym, {
          symbol: sym,
          isin: isin,
          name: d.name || q.shortName,
          currentPrice: q.regularMarketPrice,
          regularMarketPrice: q.regularMarketPrice,
          currency: q.currency || "EUR",
          source: "scalable",
          lastSyncedAt: nowSyncIso,
        });
      }
    }

    if (Object.keys(scalableQuotesMap).length > 0) {
      const quotesDocRef = db.doc(`portfolios/${userId}/settings/scalable_quotes`);
      await batch.set(quotesDocRef, scalableQuotesMap, { merge: true });
    }

    // Ensure target group (and optional native Scalable groups) exist in user settings (top-level & portfolios[])
    const prefRef = db.doc(`portfolios/${userId}/settings/preferences`);
    const prefSnap = await prefRef.get();
    if (prefSnap.exists) {
      const prefs = prefSnap.data() || {};
      const currentGroups = (prefs.groups as string[]) || ["Generale"];
      const neededGroups = new Set<string>([targetGroup]);
      if (syncNativeGroups) {
        for (const grp of fetchedPortfolioGroups) neededGroups.add(grp.name);
      }
      const missingGroups = Array.from(neededGroups).filter((g) => !currentGroups.includes(g));
      const prefUpdates: Record<string, unknown> = {};
      if (missingGroups.length > 0) {
        prefUpdates.groups = [...currentGroups, ...missingGroups].sort();
      }
      if (Array.isArray(prefs.portfolios) && prefs.portfolios.length > 0) {
        const defaultPortId = typeof prefs.defaultPortfolioId === "string" ? prefs.defaultPortfolioId : undefined;
        let portfoliosChanged = false;
        const nextPortfolios = (prefs.portfolios as Array<Record<string, unknown>>).map((p, idx) => {
          const isTarget = defaultPortId ? p.id === defaultPortId : (p.isDefault === true || idx === 0);
          if (!isTarget || !Array.isArray(p.groups)) return p;
          const pGroups = p.groups as string[];
          const pMissing = Array.from(neededGroups).filter((g) => !pGroups.includes(g));
          if (pMissing.length === 0) return p;
          portfoliosChanged = true;
          return { ...p, groups: [...pGroups, ...pMissing].sort() };
        });
        if (portfoliosChanged) {
          prefUpdates.portfolios = nextPortfolios;
        }
      }
      if (Object.keys(prefUpdates).length > 0) {
        await batch.update(prefRef, prefUpdates);
      }
    }

    // Con DPoP un elenco vuoto è un dato reale e va salvato; una sezione fallita lascia i dati precedenti
    const shouldSave = (section: ScalableSyncSection, count: number) =>
      isDpop ? !failedSections.has(section) : count > 0;

    if (shouldSave("watchlist", fetchedWatchlist.length)) {
      const wlDocRef = db.doc(`portfolios/${userId}/settings/scalable_watchlist`);
      await batch.set(
        wlDocRef,
        {
          items: fetchedWatchlist,
          updatedAt: nowSyncIso,
        },
        { merge: true },
      );
    }

    if (shouldSave("portfolioGroups", fetchedPortfolioGroups.length)) {
      const pgDocRef = db.doc(`portfolios/${userId}/settings/scalable_portfolio_groups`);
      await batch.set(
        pgDocRef,
        {
          groups: fetchedPortfolioGroups,
          updatedAt: nowSyncIso,
        },
        { merge: true },
      );
    }

    if (fetchedPortfolioSeries.length > 0) {
      const pcDocRef = db.doc(`portfolios/${userId}/settings/scalable_portfolio_chart`);
      await batch.set(
        pcDocRef,
        {
          portfolioId: resolvedPortfolioId || null,
          series: fetchedPortfolioSeries,
          updatedAt: nowSyncIso,
        },
        { merge: true },
      );
    }

    if (shouldSave("savingsPlans", fetchedSavingsPlans.length)) {
      const spDocRef = db.doc(`portfolios/${userId}/settings/scalable_savings_plans`);
      const totalMonthlyAmount = fetchedSavingsPlans
        .filter((p) => p.status === "ACTIVE")
        .reduce((sum, p) => sum + p.amount, 0);

      await batch.set(
        spDocRef,
        {
          plans: fetchedSavingsPlans,
          totalMonthlyAmount,
          updatedAt: nowSyncIso,
        },
        { merge: true },
      );
    }

    if (shouldSave("priceAlerts", fetchedPriceAlerts.length)) {
      const alertsDocRef = db.doc(`portfolios/${userId}/settings/scalable_price_alerts`);
      await batch.set(
        alertsDocRef,
        {
          alerts: fetchedPriceAlerts,
          updatedAt: nowSyncIso,
        },
        { merge: true },
      );
    }

    if (fetchedCashEvents.length > 0 && !failedSections.has("cashEvents")) {
      const round2 = (n: number) => Math.round(n * 100) / 100;
      const sumByType = (matcher: RegExp) =>
        round2(
          fetchedCashEvents
            .filter((e) => matcher.test(e.type))
            .reduce((s, e) => s + e.amount, 0),
        );
      const cashEventsRef = db.doc(`portfolios/${userId}/settings/scalable_cash_events`);
      await batch.set(
        cashEventsRef,
        {
          events: fetchedCashEvents.slice(0, 200),
          dividendsTotal: sumByType(/DISTRIBUTION|DIVIDEND/),
          interestTotal: sumByType(/INTEREST/),
          taxesTotal: sumByType(/^TAX$|TAX_/),
          depositsTotal: sumByType(/DEPOSIT/),
          withdrawalsTotal: sumByType(/WITHDRAWAL/),
          updatedAt: nowSyncIso,
        },
        { merge: true },
      );
    }

    if (fetchedTaxReport) {
      const taxDocRef = db.doc(`portfolios/${userId}/settings/scalable_tax_report`);
      await batch.set(taxDocRef, fetchedTaxReport, { merge: true });
    }

    const hasItems = (value: unknown) => Array.isArray(value) && value.length > 0;
    const cash = cashConfigUpdates({
      config,
      failedSections,
      cashBalance,
      overnight: overnightInfo,
      buyingPower: buyingPowerInfo,
      isDpop,
    });
    const totalCashBalance = cash.totalCashBalance;
    const configUpdates: Record<string, unknown> = {
      ...cash.updates,
      status: "connected",
      lastSyncedAt: nowSyncIso,
      errorMessage: FieldValue.delete(),
    };
    if (!failedSections.has("transactions")) configUpdates.syncedTransactionsCount = fetchedTransactions.length;
    if (!failedSections.has("priceAlerts")) configUpdates.priceAlertsCount = fetchedPriceAlerts.length;
    if (resolvedPortfolioId) configUpdates.selectedPortfolioId = resolvedPortfolioId;
    if (availablePortfolioIds && availablePortfolioIds.length > 0) {
      configUpdates.availablePortfolioIds = availablePortfolioIds;
    }
    if (fixedTermBalance !== undefined) {
      configUpdates.fixedTermBalance = fixedTermBalance;
    } else if (isDpop && !failedSections.has("fixedTerm")) {
      configUpdates.fixedTermBalance = FieldValue.delete();
    }
    if (fixedTermAccounts && fixedTermAccounts.length > 0) {
      configUpdates.fixedTermAccounts = fixedTermAccounts;
    } else if (fixedTermBalance === undefined && !isDemo && !failedSections.has("fixedTerm")) {
      configUpdates.fixedTermAccounts = FieldValue.delete();
    }
    if (fetchedTaxReport) {
      configUpdates.taxLossesTotal = fetchedTaxReport.totalActiveLosses;
    }
    // Wealth e previdenza non sono offerti a tutti: l'errore conta solo per chi ha già quei conti
    const incompleteSections = Array.from(failedSections).filter((section) =>
      section === "wealth" ? hasItems(config.wealthPortfolios) :
        section === "retirement" ? hasItems(config.retirementAccounts) : true);
    if (isDpop) {
      configUpdates.lastFullSyncIncompleteSections = incompleteSections;
      // Senza movimenti letti per intero restano il deposito, il riferimento e le differenze precedenti
      if (transactionsOk) {
        configUpdates.lastFullSyncAt = nowSyncIso;
        configUpdates.syncedPortfolioId = resolvedPortfolioId;
        configUpdates.syncedHoldings = holdingsSnapshot(fetchedHoldings, fetchedCryptoCoins);
        configUpdates.positionMismatches = computePositionMismatches({
          docs: plan.resultingDocs,
          holdings: fetchedHoldings,
          assets: existingAssets,
          portfolioId: resolvedPortfolioId,
          cryptoIsins: fetchedCryptoIsins,
        });
      }
      if (!failedSections.has("wealth")) configUpdates.wealthPortfolios = wealthPortfolios;
      if (!failedSections.has("retirement")) configUpdates.retirementAccounts = retirementAccounts;
      // Lo scollegamento può arrivare a metà sincronizzazione: non va annullato riscrivendo "connected"
      const secretSnap = await scalableSecretsRef(db, userId).get();
      if (!secretSnap.data()?.apiToken) {
        throw new HttpsError("aborted", "Conto scollegato durante la sincronizzazione.");
      }
    }
    await batch.update(configDocRef, configUpdates);

    await batch.commit();

    return {
      success: true,
      mode: "full" as const,
      importedCount: plan.creates.length,
      updatedCount: plan.updates.length,
      deduplicatedCount: plan.deduplicatedCount,
      totalTransactions: fetchedTransactions.length,
      savingsPlansCount: fetchedSavingsPlans.length,
      priceAlertsCount: fetchedPriceAlerts.length,
      cashBalance: totalCashBalance,
      taxLossesTotal: fetchedTaxReport ? fetchedTaxReport.totalActiveLosses : 0,
      incompleteSections,
      syncedAt: nowSyncIso,
    };
  } finally {
    await releaseSyncLock(db, userId);
  }
}
