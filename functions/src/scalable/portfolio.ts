import {
  BROKER_CRYPTO_PRICE_ALERTS_QUERY,
  BROKER_PORTFOLIO_CHART_QUERY,
  BROKER_PORTFOLIO_GROUPS_QUERY,
  BROKER_PRICE_ALERTS_QUERY,
  BROKER_SAVINGS_PLANS_QUERY,
  BROKER_TRANSACTION_DETAILS_QUERY,
  BROKER_TRANSACTIONS_QUERY,
  BROKER_WATCHLIST_QUERY,
  FIXED_TERM_DETAILS_QUERY,
  FIXED_TERM_LIST_QUERY,
  ScalableGraphQLResponseData,
} from "../scalableQueries.js";
import { RetirementAccountSummary, WealthPortfolioSummary } from "../scalableInsights.js";
import {
  NON_EXECUTED_TX_STATUS,
  MAX_TX_PAGES,
  MAX_TX_DETAILS_PER_SYNC,
  SCALABLE_ISIN_PATTERN,
} from "./config.js";
import {
  ScalableTransactionPayload,
  ScalableCashEventPayload,
  ScalableKeyPair,
  ScalableWatchlistItemPayload,
  ScalablePortfolioGroupPayload,
  FixedTermAccountSummary,
  ScalableSyncSection,
  ScalableSessionContext,
  ScalableSavingsPlanPayload,
  ScalablePriceAlertPayload,
  ScalableTaxReportPayload,
  ScalableHolding,
  ScalableOvernight,
} from "./types.js";
import { mapScalableInstrumentCategory } from "./categories.js";
import { executeScalableGraphQL } from "./client.js";
import { resolveScalableIds, fetchWealthPortfolios, fetchRetirementAccounts } from "./account.js";
import { readUserScalableQuoteSource } from "./quotes.js";
import {
  calculateTaxReportFromTransactions,
  parseSavingsPlansFromBrokerData,
  parsePriceAlertsFromBrokerData,
  parseWatchlistFromBrokerData,
  parsePortfolioGroupsFromBrokerData,
} from "./parsers.js";
import {
  fetchScalableLimits,
  fetchScalableOvernight,
  fetchScalableRawHoldings,
  mapScalableHoldings,
  ScalableRawCryptoCoins,
} from "./portfolioSections.js";

/**
 * Fetches holdings, limits, transactions (paginated + crypto + cash + details),
 * savings plans, price alerts, watchlist, portfolio groups, and overnight/fixed-term savings via Scalable GraphQL.
 */
export async function fetchScalablePortfolioViaGraphQL(
  keyPair: ScalableKeyPair,
  accessToken: string,
  refreshToken?: string,
  userId?: string,
  db?: FirebaseFirestore.Firestore,
  idToken?: string,
  sessionId?: string,
  preferredPortfolioId?: string,
): Promise<{
  transactions: ScalableTransactionPayload[];
  cashEvents: ScalableCashEventPayload[];
  savingsPlans: ScalableSavingsPlanPayload[];
  priceAlerts: ScalablePriceAlertPayload[];
  watchlist: ScalableWatchlistItemPayload[];
  portfolioGroups: ScalablePortfolioGroupPayload[];
  taxReport: ScalableTaxReportPayload | null;
  failedSections: ScalableSyncSection[];
  portfolioSeries?: NonNullable<NonNullable<ScalableGraphQLResponseData["account"]>["brokerPortfolio"]>["timeseries"];
  cryptoIsins?: string[];
  /** Quantità per moneta, solo per capire se qualcosa è cambiato */
  cryptoCoins: ScalableRawCryptoCoins;
  cashBalance: number;
  buyingPower?: {
    cashAvailableToInvest?: number;
    pendingBuyOrdersAmount?: number;
    pendingSavingsPlanAmount?: number;
    estimatedTaxes?: number;
    loaned?: number;
  };
  overnight?: ScalableOvernight;
  fixedTermBalance?: number;
  fixedTermAccounts?: FixedTermAccountSummary[];
  wealthPortfolios: WealthPortfolioSummary[];
  retirementAccounts: RetirementAccountSummary[];
  holdings: ScalableHolding[];
  accountId: string;
  portfolioId: string;
  availablePortfolioIds: string[];
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  sessionId?: string;
}> {
  const resolved = await resolveScalableIds(
    keyPair,
    accessToken,
    refreshToken,
    userId,
    db,
    idToken,
    sessionId,
    preferredPortfolioId,
  );
  const accountId = resolved.accountId;
  const portfolioId = resolved.portfolioId;
  const availablePortfolioIds = resolved.availablePortfolioIds;
  let currentToken = resolved.accessToken;
  let currentRefresh = resolved.refreshToken;
  let currentIdToken = resolved.idToken;
  let currentSessionId = resolved.sessionId;

  const quoteSource = (db && userId) ? await readUserScalableQuoteSource(db, userId) : "CONSOLIDATED";

  const failedSections = new Set<ScalableSyncSection>();
  const transactions: ScalableTransactionPayload[] = [];
  const cashEvents: ScalableCashEventPayload[] = [];
  let savingsPlans: ScalableSavingsPlanPayload[] = [];
  let priceAlerts: ScalablePriceAlertPayload[] = [];

  // 1. e 2. Liquidità e posizioni
  const session: ScalableSessionContext = {
    keyPair,
    accountId,
    portfolioId,
    accessToken: currentToken,
    refreshToken: currentRefresh,
    idToken: currentIdToken,
    sessionId: currentSessionId,
  };
  const limits = await fetchScalableLimits(session, failedSections, userId, db);
  const { rawHoldings, rawCryptoCoins } = await fetchScalableRawHoldings(session, quoteSource, userId, db);
  currentToken = session.accessToken;
  currentRefresh = session.refreshToken;
  currentIdToken = session.idToken;
  currentSessionId = session.sessionId;

  // Lookup map of ISIN -> Holding info + Crypto Ticker -> Backing ETP ISIN
  const isinToHolding = new Map<string, { name: string; type: string; midPrice: number; fifoPrice: number }>();
  for (const h of rawHoldings) {
    if (h.isin) {
      const qty = Number(h.inventory?.position?.filled || 0);
      const fifo = Number(h.inventory?.position?.fifoPrice || 0);
      const mid = Number(h.quoteTick?.midPrice || 0);
      const val = Number(h.portfolioIsinPerformance?.valuation || 0);
      const priceFromVal = (qty > 0 && val > 0) ? (val / qty) : 0;
      const bestPrice = mid > 0 ? mid : (priceFromVal > 0 ? priceFromVal : fifo);
      isinToHolding.set(h.isin, {
        name: h.name || h.isin,
        type: h.type || "Azioni",
        midPrice: bestPrice,
        fifoPrice: fifo,
      });
    }
  }
  const cryptoTickerToInfo = new Map<string, { name: string; isin?: string }>();
  for (const coin of rawCryptoCoins) {
    const ticker = (coin.ticker || "").toUpperCase();
    if (ticker) {
      cryptoTickerToInfo.set(ticker, {
        name: coin.name || ticker,
        isin: coin.inventory?.isin || undefined,
      });
    }
  }

  // 3. Fetch Transactions with full cursor pagination (securities + non-trade + ELTIF + cash + crypto)
  try {
    let brokerCursor: string | null = null;
    let cryptoCursor: string | null = null;
    let fetchBroker = true;
    let fetchCrypto = true;
    const seenTxIds = new Set<string>();

    for (let page = 0; page < MAX_TX_PAGES && (fetchBroker || fetchCrypto); page++) {
      const res = await executeScalableGraphQL(
        BROKER_TRANSACTIONS_QUERY,
        {
          accountId,
          portfolioId,
          brokerInput: { pageSize: 100, cursor: fetchBroker ? brokerCursor : null },
          cryptoInput: { pageSize: 100, cursor: fetchCrypto ? cryptoCursor : null },
          includeSecurities: fetchBroker,
          includeCrypto: fetchCrypto,
        },
        "BrokerTransactions",
        keyPair,
        currentToken,
        currentRefresh,
        userId,
        db,
        currentIdToken,
        currentSessionId,
      );
      currentToken = res.currentAccessToken;
      currentRefresh = res.currentRefreshToken;
      currentIdToken = res.currentIdToken;
      currentSessionId = res.currentSessionId;

      if (fetchBroker) {
        const more = res.data?.account?.brokerPortfolio?.moreTransactions;
        if (!Array.isArray(more?.transactions)) {
          throw new Error("Scalable GraphQL: movimenti assenti nella risposta.");
        }
        const rawTxs = more.transactions;
        for (const tx of rawTxs) {
          if (tx.isCancellation) continue;
          if (tx.status && NON_EXECUTED_TX_STATUS.test(String(tx.status))) continue;
          const txId = tx.id || `sc_tx_${transactions.length}_${cashEvents.length}`;
          if (seenTxIds.has(txId)) continue;
          seenTxIds.add(txId);

          if (tx.__typename === "BrokerSecurityTransactionSummary" || tx.securityTransactionType) {
            const qty = Math.abs(Number(tx.quantity || 0));
            const amt = Math.abs(Number(tx.amount || 0));
            const price = qty > 0 ? amt / qty : amt;
            const isSell = String(tx.side || tx.securityTransactionType || "").toUpperCase().includes("SELL");
            if (qty > 0 && price > 0) {
              const holdingInfo = tx.isin ? isinToHolding.get(tx.isin) : undefined;
              const name = holdingInfo?.name || tx.description || tx.isin || "Asset Scalable";
              transactions.push({
                id: txId,
                symbol: tx.isin || "UNKNOWN",
                name,
                quantity: qty,
                price: Math.round(price * 10000) / 10000,
                date: tx.lastEventDateTime || new Date().toISOString(),
                type: isSell ? "SELL" : "BUY",
                isin: tx.isin,
                currency: tx.currency || "EUR",
                category: mapScalableInstrumentCategory(holdingInfo?.type),
                needsDetailsLookup: Boolean(tx.id),
              });
            }
          } else if (tx.__typename === "BrokerEltifTransactionSummary") {
            const qty = Math.abs(Number(tx.eltifQuantity || 0));
            const amt = Math.abs(Number(tx.amount || 0));
            const price = qty > 0 ? amt / qty : amt;
            const isSell = String(tx.side || tx.securityTransactionType || "").toUpperCase().includes("SELL");
            if (qty > 0 && price > 0 && tx.isin) {
              const holdingInfo = isinToHolding.get(tx.isin);
              transactions.push({
                id: txId,
                symbol: tx.isin,
                name: holdingInfo?.name || tx.description || tx.isin,
                quantity: qty,
                price: Math.round(price * 10000) / 10000,
                date: tx.lastEventDateTime || new Date().toISOString(),
                type: isSell ? "SELL" : "BUY",
                isin: tx.isin,
                currency: tx.currency || "EUR",
                category: "Azioni",
              });
            }
          } else if (tx.__typename === "BrokerNonTradeSecurityTransactionSummary" && tx.isin) {
            const qty = Math.abs(Number(tx.quantity || 0));
            const amt = Math.abs(Number(tx.amount || 0));
            const kind = String(tx.nonTradeSecurityTransactionType || "").toUpperCase();
            if (qty > 0 && (kind.includes("IN") || kind.includes("OUT"))) {
              const holdingInfo = isinToHolding.get(tx.isin);
              const fallbackPrice = holdingInfo?.fifoPrice || holdingInfo?.midPrice || 0;
              const price = amt > 0 ? amt / qty : fallbackPrice;
              if (price > 0) {
                transactions.push({
                  id: txId,
                  symbol: tx.isin,
                  name: holdingInfo?.name || tx.description || tx.isin,
                  quantity: qty,
                  price: Math.round(price * 10000) / 10000,
                  date: tx.lastEventDateTime || new Date().toISOString(),
                  type: kind.includes("OUT") ? "SELL" : "BUY",
                  isin: tx.isin,
                  currency: tx.currency || "EUR",
                  category: mapScalableInstrumentCategory(holdingInfo?.type),
                });
              }
            }
          } else if (tx.__typename === "BrokerCashTransactionSummary" || tx.cashTransactionType) {
            const amt = Number(tx.amount || 0);
            if (Number.isFinite(amt) && amt !== 0) {
              cashEvents.push({
                id: txId,
                type: String(tx.cashTransactionType || tx.type || "CASH").toUpperCase(),
                amount: Math.round(amt * 100) / 100,
                currency: (tx.currency || "EUR").toUpperCase(),
                date: tx.lastEventDateTime || new Date().toISOString(),
                ...(tx.description ? { description: tx.description } : {}),
                ...(tx.relatedIsin ? { relatedIsin: tx.relatedIsin } : {}),
              });
            }
          }
        }
        const nextCursor = more.cursor || null;
        if (!nextCursor || nextCursor === brokerCursor || rawTxs.length === 0) {
          fetchBroker = false;
        } else {
          brokerCursor = nextCursor;
        }
      }

      if (fetchCrypto) {
        const cMore = res.data?.account?.brokerPortfolio?.crypto?.moreTransactions;
        const rawCryptoTxs = cMore?.transactions || [];
        for (const ctx of rawCryptoTxs) {
          if (ctx.status && NON_EXECUTED_TX_STATUS.test(String(ctx.status))) continue;
          const txId = ctx.id ? `crypto_${ctx.id}` : `sc_crypto_tx_${transactions.length}`;
          if (seenTxIds.has(txId)) continue;
          seenTxIds.add(txId);

          const ticker = (ctx.ticker || "").toUpperCase();
          const qty = Math.abs(Number(ctx.coinQuantity ?? ctx.quantity ?? 0));
          const amt = Math.abs(Number(ctx.amount || 0));
          const price = qty > 0 ? amt / qty : amt;
          const kind = String(ctx.side || ctx.securityTransactionType || ctx.nonTradeSecurityTransactionType || "").toUpperCase();
          const isSell = kind.includes("SELL") || kind.includes("OUT");
          if (qty > 0 && price > 0 && ticker) {
            const coinInfo = cryptoTickerToInfo.get(ticker);
            transactions.push({
              id: txId,
              symbol: coinInfo?.isin || `${ticker}-EUR`,
              name: coinInfo?.name || ctx.description || ticker,
              quantity: qty,
              price: Math.round(price * 10000) / 10000,
              date: ctx.lastEventDateTime || new Date().toISOString(),
              type: isSell ? "SELL" : "BUY",
              isin: coinInfo?.isin,
              currency: ctx.currency || "EUR",
              category: "Cripto",
            });
          }
        }
        const nextCCursor = cMore?.cursor || null;
        if (!nextCCursor || nextCCursor === cryptoCursor || rawCryptoTxs.length === 0) {
          fetchCrypto = false;
        } else {
          cryptoCursor = nextCCursor;
        }
      }
    }
  } catch (err) {
    console.warn("Scalable Transactions query warning:", err);
    failedSections.add("transactions");
    failedSections.add("cashEvents");
  }

  // Arricchimento fee, tasse e averagePrice reale via BrokerTransactionDetails sui movimenti recenti
  if (db && userId) {
    try {
      const existingSnap = await db.collection(`portfolios/${userId}/transactions`)
        .where("source", "==", "scalable_mcp")
        .get();
      const alreadyDetailedIds = new Set<string>();
      const existingFeeByExternalId = new Map<string, { fee?: number; taxes?: number; price?: number }>();
      existingSnap.forEach((docSnap) => {
        const d = docSnap.data();
        const extId = typeof d.externalId === "string" ? d.externalId : "";
        if (extId && d.detailsSynced === true) {
          alreadyDetailedIds.add(extId);
          existingFeeByExternalId.set(extId, {
            fee: typeof d.fee === "number" ? d.fee : undefined,
            taxes: typeof d.taxes === "number" ? d.taxes : undefined,
            price: typeof d.purchasePrice === "number" ? d.purchasePrice : undefined,
          });
        }
      });

      for (const tx of transactions) {
        const cached = existingFeeByExternalId.get(tx.id);
        if (cached) {
          if (cached.fee !== undefined) tx.fee = cached.fee;
          if (cached.taxes !== undefined) tx.taxes = cached.taxes;
          if (cached.price !== undefined && cached.price > 0) tx.price = cached.price;
        }
      }

      const toInspect = transactions
        .filter((tx) => tx.needsDetailsLookup && !alreadyDetailedIds.has(tx.id))
        .sort((a, b) => b.date.localeCompare(a.date))
        .slice(0, MAX_TX_DETAILS_PER_SYNC);

      for (let i = 0; i < toInspect.length; i += 5) {
        const slice = toInspect.slice(i, i + 5);
        const detResults = await Promise.allSettled(
          slice.map(async (tx) => {
            const detRes = await executeScalableGraphQL(
              BROKER_TRANSACTION_DETAILS_QUERY,
              { accountId, portfolioId, transactionId: tx.id },
              "BrokerTransactionDetails",
              keyPair,
              currentToken,
              currentRefresh,
              userId,
              db,
              currentIdToken,
              currentSessionId,
            );
            const det = detRes.data?.account?.brokerPortfolio?.transactionDetails;
            if (det) {
              const feeVal = Number(
                det.fee ?? det.transactionalFee ?? det.tradeTransactionAmounts?.transactionFee ?? 0,
              );
              const taxVal = Number(
                det.taxes ?? det.aggregatedTransactionTaxes?.totalTax ?? det.tradeTransactionAmounts?.taxAmount ?? 0,
              );
              const avgPrice = Number(det.averagePrice || 0);
              if (Number.isFinite(feeVal) && feeVal >= 0) tx.fee = Math.round(feeVal * 100) / 100;
              if (Number.isFinite(taxVal) && taxVal >= 0) tx.taxes = Math.round(taxVal * 100) / 100;
              if (Number.isFinite(avgPrice) && avgPrice > 0) tx.price = Math.round(avgPrice * 10000) / 10000;
            }
            return detRes;
          }),
        );
        for (const r of detResults) {
          if (r.status === "fulfilled") {
            currentToken = r.value.currentAccessToken;
            if (r.value.currentRefreshToken) currentRefresh = r.value.currentRefreshToken;
            if (r.value.currentIdToken) currentIdToken = r.value.currentIdToken;
            if (r.value.currentSessionId) currentSessionId = r.value.currentSessionId;
          }
        }
      }
    } catch (detErr) {
      console.warn("Scalable TransactionDetails enrichment skipped:", detErr);
    }
  }

  const holdings = await mapScalableHoldings(
    { keyPair, accountId, portfolioId, accessToken: currentToken, refreshToken: currentRefresh, idToken: currentIdToken, sessionId: currentSessionId },
    rawHoldings,
    userId,
    db,
  );

  // Acquisti sintetici solo se Scalable conferma che non ci sono movimenti: dopo un errore di rete
  // duplicherebbero le posizioni già importate
  if (transactions.length === 0 && !failedSections.has("transactions")) {
    for (const h of holdings) {
      if (h.quantity <= 0) continue;
      transactions.push({
        id: `holding_${h.isin}`,
        symbol: h.isin,
        name: h.name,
        quantity: h.quantity,
        price: h.averagePrice,
        date: new Date().toISOString(),
        type: "BUY",
        isin: h.isin,
        currency: h.currency,
        category: h.category,
      });
    }
  }

  // 4. Fetch Savings Plans (PAC + crypto)
  try {
    const res = await executeScalableGraphQL(
      BROKER_SAVINGS_PLANS_QUERY,
      { accountId, portfolioId },
      "BrokerSavingsPlans",
      keyPair,
      currentToken,
      currentRefresh,
      userId,
      db,
      currentIdToken,
      currentSessionId,
    );
    currentToken = res.currentAccessToken;
    currentRefresh = res.currentRefreshToken;
    currentIdToken = res.currentIdToken;
    currentSessionId = res.currentSessionId;
    if (!res.data?.account?.brokerPortfolio) throw new Error("Scalable GraphQL: piani assenti nella risposta.");
    savingsPlans = parseSavingsPlansFromBrokerData(res.data.account.brokerPortfolio);
  } catch (err) {
    console.warn("Scalable Savings Plans query warning:", err);
    failedSections.add("savingsPlans");
  }

  // 5. Fetch Price Alerts (securities + crypto)
  try {
    const [secRes, cryptoRes] = await Promise.all([
      executeScalableGraphQL(
        BROKER_PRICE_ALERTS_QUERY,
        { accountId, portfolioId, activeOnly: false },
        "BrokerPriceAlerts",
        keyPair,
        currentToken,
        currentRefresh,
        userId,
        db,
        currentIdToken,
        currentSessionId,
      ),
      executeScalableGraphQL(
        BROKER_CRYPTO_PRICE_ALERTS_QUERY,
        { accountId, portfolioId },
        "BrokerCryptoPriceAlerts",
        keyPair,
        currentToken,
        undefined,
        userId,
        db,
        currentIdToken,
        currentSessionId,
      ).catch(() => null),
    ]);
    currentToken = secRes.currentAccessToken;
    currentRefresh = secRes.currentRefreshToken;
    currentIdToken = secRes.currentIdToken;
    currentSessionId = secRes.currentSessionId;
    if (!secRes.data?.account?.brokerPortfolio) throw new Error("Scalable GraphQL: avvisi assenti nella risposta.");
    priceAlerts = parsePriceAlertsFromBrokerData(secRes.data, cryptoRes?.data);
  } catch (err) {
    console.warn("Scalable Price Alerts query warning:", err);
    failedSections.add("priceAlerts");
  }

  // 6. Fetch Overnight Savings (tasso di interesse reale e giacenza), movimenti Overnight & Fixed-Term
  const overnightSession: ScalableSessionContext = {
    keyPair,
    accountId,
    portfolioId,
    accessToken: currentToken,
    refreshToken: currentRefresh,
    idToken: currentIdToken,
    sessionId: currentSessionId,
  };
  const overnight = await fetchScalableOvernight(overnightSession, failedSections, cashEvents, userId, db);
  currentToken = overnightSession.accessToken;
  currentRefresh = overnightSession.refreshToken;
  currentIdToken = overnightSession.idToken;
  currentSessionId = overnightSession.sessionId;
  let fixedTermBalance: number | undefined;
  let fixedTermAccounts: FixedTermAccountSummary[] | undefined;

  try {
    const ftRes = await executeScalableGraphQL(
      FIXED_TERM_LIST_QUERY,
      { accountId },
      "ListFixedTermAccounts",
      keyPair,
      currentToken,
      currentRefresh,
      userId,
      db,
      currentIdToken,
      currentSessionId,
    );
    currentToken = ftRes.currentAccessToken;
    if (ftRes.currentRefreshToken) currentRefresh = ftRes.currentRefreshToken;
    if (ftRes.currentIdToken) currentIdToken = ftRes.currentIdToken;
    if (ftRes.currentSessionId) currentSessionId = ftRes.currentSessionId;
    if (!ftRes.data?.account) throw new Error("Scalable GraphQL: depositi vincolati assenti nella risposta.");
    const activeFt = (ftRes.data.account.fixedTermSavingsAccounts || []).filter((f) =>
      f.configuration === "SINGLE" &&
      ["ACTIVE", "PENDING", "CANCELLATION_REQUESTED"].includes(String(f.state || "").toUpperCase()),
    );
    if (activeFt.length > 0) {
      fixedTermBalance = Math.round(
        activeFt.reduce((sum, f) => sum + Number(f.totalAmount || 0), 0) * 100,
      ) / 100;
      const detailsList: FixedTermAccountSummary[] = [];
      for (const ft of activeFt.slice(0, 10)) {
        if (!ft.id) continue;
        let detail: NonNullable<ScalableGraphQLResponseData["account"]>["fixedTermSavingsAccount"] | null = null;
        const detRes = await executeScalableGraphQL(
          FIXED_TERM_DETAILS_QUERY,
          { accountId, fixedTermAccountId: ft.id },
          "GetFixedTermAccount",
          keyPair,
          currentToken,
          currentRefresh,
          userId,
          db,
          currentIdToken,
          currentSessionId,
        ).catch(() => null);
        if (detRes) {
          currentToken = detRes.currentAccessToken;
          if (detRes.currentRefreshToken) currentRefresh = detRes.currentRefreshToken;
          if (detRes.currentIdToken) currentIdToken = detRes.currentIdToken;
          if (detRes.currentSessionId) currentSessionId = detRes.currentSessionId;
          detail = detRes.data?.account?.fixedTermSavingsAccount || null;
        }
        const normRate = (r: unknown): number | undefined => {
          const n = Number(r);
          if (!Number.isFinite(n) || n < 0) return undefined;
          return n <= 1 ? Math.round(n * 10000) / 100 : Math.round(n * 100) / 100;
        };
        detailsList.push({
          id: ft.id,
          name: detail?.personalizations?.name || ft.personalizations?.name || undefined,
          state: String(detail?.state || ft.state || "ACTIVE"),
          fixedTerm: detail?.fixedTerm || ft.fixedTerm || undefined,
          interestRate: normRate(detail?.interestRate ?? ft.interestRate),
          effectiveInterestRate: normRate(detail?.effectiveInterestRate),
          totalAmount: Math.round(Number(detail?.totalAmount ?? ft.totalAmount ?? 0) * 100) / 100,
          currentAccruedAmount: detail?.currentAccruedAmount !== undefined ?
            Math.round(Number(detail.currentAccruedAmount) * 100) / 100 :
            undefined,
          estimatedPayoutAmount: detail?.estimatedPayoutAmount !== undefined ?
            Math.round(Number(detail.estimatedPayoutAmount) * 100) / 100 :
            undefined,
          autoRenewal: typeof detail?.autoRenewal === "boolean" ? detail.autoRenewal : undefined,
          startDate: detail?.startDate?.time || undefined,
          endDate: detail?.endDate?.time || ft.endDate?.time || undefined,
        });
      }
      if (detailsList.length > 0) fixedTermAccounts = detailsList;
    }
  } catch (ftErr) {
    console.warn("Scalable FixedTerm query warning:", ftErr);
    failedSections.add("fixedTerm");
  }

  // 6b. Fetch Watchlist, Native Portfolio Groups & Official Portfolio Performance Series
  let watchlist: ScalableWatchlistItemPayload[] = [];
  let portfolioGroups: ScalablePortfolioGroupPayload[] = [];
  let portfolioSeries: NonNullable<NonNullable<ScalableGraphQLResponseData["account"]>["brokerPortfolio"]>["timeseries"] = [];
  try {
    const [wlRes, pgRes, pcRes] = await Promise.all([
      executeScalableGraphQL(
        BROKER_WATCHLIST_QUERY,
        { accountId, portfolioId, includeYearToDate: true, quoteSource },
        "BrokerWatchlist",
        keyPair,
        currentToken,
        currentRefresh,
        userId,
        db,
        currentIdToken,
        currentSessionId,
      ).catch(() => null),
      executeScalableGraphQL(
        BROKER_PORTFOLIO_GROUPS_QUERY,
        { accountId, portfolioId },
        "BrokerPortfolioGroups",
        keyPair,
        currentToken,
        currentRefresh,
        userId,
        db,
        currentIdToken,
        currentSessionId,
      ).catch(() => null),
      executeScalableGraphQL(
        BROKER_PORTFOLIO_CHART_QUERY,
        { accountId, portfolioId },
        "BrokerPortfolioChart",
        keyPair,
        currentToken,
        currentRefresh,
        userId,
        db,
        currentIdToken,
        currentSessionId,
      ).catch(() => null),
    ]);
    if (wlRes) {
      currentToken = wlRes.currentAccessToken;
      if (wlRes.currentRefreshToken) currentRefresh = wlRes.currentRefreshToken;
      if (wlRes.currentIdToken) currentIdToken = wlRes.currentIdToken;
      if (wlRes.currentSessionId) currentSessionId = wlRes.currentSessionId;
    }
    if (wlRes?.data?.account?.brokerPortfolio) watchlist = parseWatchlistFromBrokerData(wlRes.data);
    else failedSections.add("watchlist");
    if (pgRes) {
      currentToken = pgRes.currentAccessToken;
      if (pgRes.currentRefreshToken) currentRefresh = pgRes.currentRefreshToken;
      if (pgRes.currentIdToken) currentIdToken = pgRes.currentIdToken;
      if (pgRes.currentSessionId) currentSessionId = pgRes.currentSessionId;
    }
    if (pgRes?.data?.account?.brokerPortfolio) portfolioGroups = parsePortfolioGroupsFromBrokerData(pgRes.data);
    else failedSections.add("portfolioGroups");
    if (pcRes) {
      currentToken = pcRes.currentAccessToken;
      if (pcRes.currentRefreshToken) currentRefresh = pcRes.currentRefreshToken;
      if (pcRes.currentIdToken) currentIdToken = pcRes.currentIdToken;
      if (pcRes.currentSessionId) currentSessionId = pcRes.currentSessionId;
      portfolioSeries = pcRes.data?.account?.brokerPortfolio?.timeseries || [];
      console.log(
        "[Scalable PortfolioChart] timeframes:",
        portfolioSeries.map((s) => s.timeframe || "?").join(",") || "none",
      );
    }
  } catch (extraErr) {
    console.warn("Scalable Watchlist/Groups query warning:", extraErr);
    failedSections.add("watchlist");
    failedSections.add("portfolioGroups");
  }

  // 6c. Portafogli Wealth e conti previdenza: chi non li ha riceve elenchi vuoti
  const wealthSession: ScalableSessionContext = {
    keyPair,
    accountId,
    portfolioId,
    accessToken: currentToken,
    refreshToken: currentRefresh,
    idToken: currentIdToken,
    sessionId: currentSessionId,
  };
  let wealthPortfolios: WealthPortfolioSummary[] = [];
  let retirementAccounts: RetirementAccountSummary[] = [];
  try {
    wealthPortfolios = await fetchWealthPortfolios(wealthSession, userId, db);
  } catch (err) {
    console.warn("Scalable Wealth query warning:", err);
    failedSections.add("wealth");
  }
  try {
    retirementAccounts = await fetchRetirementAccounts(wealthSession, userId, db);
  } catch (err) {
    console.warn("Scalable Retirement query warning:", err);
    failedSections.add("retirement");
  }

  // 7. Calculate Tax Report (con movimenti incompleti le minusvalenze sarebbero sbagliate)
  const taxReport = failedSections.has("transactions") ? null : calculateTaxReportFromTransactions(transactions);
  const cryptoIsins = Array.from(
    new Set(
      rawCryptoCoins
        .map((c) => (c.inventory?.isin || "").trim().toUpperCase())
        .filter((s) => SCALABLE_ISIN_PATTERN.test(s)),
    ),
  );

  return {
    transactions,
    cashEvents,
    savingsPlans,
    priceAlerts,
    watchlist,
    portfolioGroups,
    taxReport,
    failedSections: Array.from(failedSections),
    portfolioSeries,
    cryptoIsins,
    cryptoCoins: rawCryptoCoins,
    cashBalance: limits.cashBalance,
    buyingPower: limits.buyingPower,
    overnight,
    fixedTermBalance,
    fixedTermAccounts,
    wealthPortfolios,
    retirementAccounts,
    holdings,
    accountId,
    portfolioId,
    availablePortfolioIds,
    accessToken: wealthSession.accessToken,
    refreshToken: wealthSession.refreshToken,
    idToken: wealthSession.idToken,
    sessionId: wealthSession.sessionId,
  };
}
