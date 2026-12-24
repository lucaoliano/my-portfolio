// Parti del portafoglio lette sia dalla sincronizzazione completa sia da quella rapida

import { Firestore } from "firebase-admin/firestore";
import {
  BROKER_HOLDINGS_QUERY,
  BROKER_LIMITS_QUERY,
  DISCOVER_OVERNIGHT_ACCOUNTS_QUERY,
  OVERNIGHT_SUMMARY_QUERY,
  OVERNIGHT_TRANSACTIONS_QUERY,
  ScalableGraphQLResponseData,
} from "../scalableQueries.js";
import { yearToDatePercent } from "../scalableInsights.js";
import { NON_EXECUTED_TX_STATUS } from "./config.js";
import {
  ScalableCashEventPayload,
  ScalableHolding,
  ScalableOvernight,
  ScalableSessionContext,
  ScalableSyncSection,
} from "./types.js";
import { runInSession } from "./account.js";
import { mapScalableInstrumentCategory } from "./categories.js";
import { extractOneDayChange, fetchScalableOneDayFromChart, ScalableQuoteSource } from "./quotes.js";

export type ScalableRawHoldings = NonNullable<
  NonNullable<NonNullable<NonNullable<ScalableGraphQLResponseData["account"]>["brokerPortfolio"]>["inventory"]>["items"]
>;
export type ScalableRawCryptoCoins = NonNullable<
  NonNullable<NonNullable<NonNullable<ScalableGraphQLResponseData["account"]>["brokerPortfolio"]>["crypto"]>["coins"]
>;

export async function fetchScalableLimits(
  session: ScalableSessionContext,
  failedSections: Set<ScalableSyncSection>,
  userId?: string,
  db?: Firestore,
): Promise<{
  cashBalance: number;
  buyingPower?: {
    cashAvailableToInvest?: number;
    pendingBuyOrdersAmount?: number;
    pendingSavingsPlanAmount?: number;
    estimatedTaxes?: number;
    loaned?: number;
  };
}> {
  let cashBalance = 0;
  try {
    const data = await runInSession(
      session, BROKER_LIMITS_QUERY, { accountId: session.accountId, portfolioId: session.portfolioId }, "BrokerLimits", userId, db,
    );
    const bp = data?.account?.brokerPortfolio?.payments?.buyingPower;
    if (bp?.cashBalance !== undefined && bp?.cashBalance !== null) {
      cashBalance = Number(bp.cashBalance);
    } else {
      failedSections.add("limits");
    }
    if (bp) {
      const num = (v: unknown) => v !== undefined ? Number(v) : undefined;
      return {
        cashBalance,
        buyingPower: {
          cashAvailableToInvest: num(bp.cashAvailableToInvest),
          pendingBuyOrdersAmount: num(bp.pendingBuyOrdersAmount),
          pendingSavingsPlanAmount: num(bp.pendingSavingsPlanAmount),
          estimatedTaxes: num(bp.estimatedTaxes),
          loaned: num(bp.loaned),
        },
      };
    }
  } catch (err) {
    console.warn("Scalable Limits query warning:", err);
    failedSections.add("limits");
  }
  return { cashBalance };
}

/** Senza posizioni la sincronizzazione si ferma: i movimenti importati avrebbero nomi e simboli sbagliati. */
export async function fetchScalableRawHoldings(
  session: ScalableSessionContext,
  quoteSource: ScalableQuoteSource,
  userId?: string,
  db?: Firestore,
): Promise<{ rawHoldings: ScalableRawHoldings; rawCryptoCoins: ScalableRawCryptoCoins }> {
  const data = await runInSession(
    session,
    BROKER_HOLDINGS_QUERY,
    { accountId: session.accountId, portfolioId: session.portfolioId, includeYearToDate: true, quoteSource },
    "BrokerHoldings",
    userId,
    db,
  );
  const holdingsPortfolio = data?.account?.brokerPortfolio;
  if (!Array.isArray(holdingsPortfolio?.inventory?.items)) {
    throw new Error("Scalable GraphQL: posizioni assenti nella risposta.");
  }
  const rawHoldings = holdingsPortfolio.inventory.items;
  const rawCryptoCoins = data?.account?.brokerPortfolio?.crypto?.coins || [];
  console.log(`[Scalable Holdings] Fetched ${rawHoldings.length} securities, ${rawCryptoCoins.length} crypto`);
  return { rawHoldings, rawCryptoCoins };
}

/** Posizioni con quotazione live e performance ONE_DAY. */
export async function mapScalableHoldings(
  session: ScalableSessionContext,
  rawHoldings: ScalableRawHoldings,
  userId?: string,
  db?: Firestore,
): Promise<ScalableHolding[]> {
  const holdings: ScalableHolding[] = [];

  for (const item of rawHoldings) {
    const qty = Number(item.inventory?.position?.filled || 0);
    const fifo = Number(item.inventory?.position?.fifoPrice || 0);
    const mid = Number(item.quoteTick?.midPrice || 0);
    const val = Number(item.portfolioIsinPerformance?.valuation || 0);
    const priceFromValuation = (qty > 0 && val > 0) ? (val / qty) : 0;
    const currentPrice = mid > 0 ? mid : (priceFromValuation > 0 ? priceFromValuation : fifo);
    const finalValuation = val > 0 ? val : (qty * currentPrice);
    const curr = (item.quoteTick?.currency || item.portfolioIsinPerformance?.currency || "EUR").toUpperCase();
    const cat = mapScalableInstrumentCategory(item.type);
    const marketTime = item.quoteTick?.timestampUtc?.time || undefined;
    let { dailyChangePercent, dailyChange } = extractOneDayChange(
      item.quoteTick?.performancesByTimeframe,
      currentPrice,
    );
    if (dailyChangePercent === undefined && item.isin && currentPrice > 0) {
      const chartDaily = await fetchScalableOneDayFromChart(
        { ...session },
        item.isin,
        currentPrice,
        userId,
        db,
      );
      if (chartDaily) {
        dailyChangePercent = chartDaily.dailyChangePercent;
        dailyChange = chartDaily.dailyChange;
      }
    }

    if (item.isin) {
      holdings.push({
        isin: item.isin,
        name: item.name || item.isin,
        quantity: qty,
        pendingQuantity: Number(item.inventory?.position?.pending || 0),
        currentPrice: Math.round(currentPrice * 10000) / 10000,
        averagePrice: fifo > 0 ? fifo : (Math.round(currentPrice * 10000) / 10000),
        valuation: Math.round(finalValuation * 100) / 100,
        dailyChangePercent,
        dailyChange,
        ytdChangePercent: yearToDatePercent(item.quoteTick?.performancesByTimeframe),
        isOutdated: item.quoteTick?.isOutdated,
        marketTime,
        currency: curr,
        category: cat,
        instrumentType: item.type ? String(item.type) : null,
      });
    }
  }
  return holdings;
}

/**
 * Conti Overnight personali attivi. `cashEvents` null = non leggere i movimenti (sincronizzazione rapida).
 */
export async function fetchScalableOvernight(
  session: ScalableSessionContext,
  failedSections: Set<ScalableSyncSection>,
  cashEvents: ScalableCashEventPayload[] | null,
  userId?: string,
  db?: Firestore,
): Promise<ScalableOvernight | undefined> {
  const accountId = session.accountId;
  try {
    const ovData = await runInSession(session, DISCOVER_OVERNIGHT_ACCOUNTS_QUERY, { accountId }, "DiscoverOvernightAccounts", userId, db);
    if (!ovData?.account) throw new Error("Scalable GraphQL: conti Overnight assenti nella risposta.");
    const activeAccounts = (ovData.account.savingsAccounts || []).filter(
      (a) =>
        a.id &&
        a.__typename === "OvernightSavingsAccount" &&
        a.configuration === "SINGLE" &&
        String(a.state || "").toUpperCase() === "ACTIVE",
    );
    if (activeAccounts.length > 0) {
      let totalOv = 0;
      let accruedOv = 0;
      let estNextPayoutOv = 0;
      let lifetimeAccruedOv = 0;
      let bearingOv = 0;
      let hasBearing = false;
      let nextPayoutIso: string | undefined;
      let ratePct: number | undefined;
      const existingCashEventIds = new Set((cashEvents || []).map((e) => e.id));
      for (const acc of activeAccounts) {
        const sumData = await runInSession(
          session, OVERNIGHT_SUMMARY_QUERY, { accountId, savingsAccountId: acc.id! }, "OvernightSummary", userId, db,
        );
        const sa = sumData?.account?.savingsAccount;
        if (!sa) throw new Error("Scalable GraphQL: saldo Overnight assente nella risposta.");
        {
          totalOv += Number(sa.totalAmount || 0);
          accruedOv += Number(sa.interests?.currentAccruedAmount || 0);
          estNextPayoutOv += Number(sa.interests?.estimatedNextPayoutAmount || 0);
          lifetimeAccruedOv += Number(sa.interests?.depositAccruedLifetimeAmount || 0);
          if (sa.interests?.currentInterestBearingAmount !== undefined) {
            bearingOv += Number(sa.interests.currentInterestBearingAmount || 0);
            hasBearing = true;
          }
          const ep = Number(sa.interests?.nextPayoutDate?.epochSecond);
          if (!nextPayoutIso && Number.isFinite(ep) && ep > 0) {
            nextPayoutIso = new Date(ep * 1000).toISOString();
          }
          const rawRate = Number(sa.interests?.depositInterestRate);
          if (Number.isFinite(rawRate) && rawRate >= 0) {
            ratePct = rawRate <= 1 ? Math.round(rawRate * 10000) / 100 : Math.round(rawRate * 100) / 100;
          }
        }

        // Recupera gli ultimi movimenti del conto Overnight (accrediti interessi / versamenti)
        if (!cashEvents) continue;
        const ovTxRes = await runInSession(
          session, OVERNIGHT_TRANSACTIONS_QUERY, { accountId, savingsAccountId: acc.id!, input: { pageSize: 30 } },
          "OvernightTransactions", userId, db,
        ).then((data) => ({ data })).catch(() => null);
        if (!ovTxRes) {
          failedSections.add("cashEvents");
        } else {
          const ovTxs = ovTxRes.data?.account?.savingsAccount?.moreTransactions?.transactions || [];
          for (const ot of ovTxs) {
            if (!ot.id || ot.isCancellation) continue;
            if (NON_EXECUTED_TX_STATUS.test(String(ot.status || ""))) continue;
            const amt = Number(ot.amount || 0);
            if (!Number.isFinite(amt) || amt === 0) continue;
            const id = `ov_${ot.id}`;
            if (existingCashEventIds.has(id)) continue;
            existingCashEventIds.add(id);
            cashEvents.push({
              id,
              type: String(ot.cashTransactionType || ot.type || "OVERNIGHT").toUpperCase(),
              amount: amt,
              currency: ot.currency || "EUR",
              date: ot.lastEventDateTime || new Date().toISOString(),
              ...(ot.description ? { description: ot.description } : {}),
              ...(ot.relatedIsin ? { relatedIsin: ot.relatedIsin } : {}),
            });
          }
        }
      }
      return {
        balance: Math.round(totalOv * 100) / 100,
        interestRate: ratePct,
        accruedAmount: Math.round(accruedOv * 100) / 100,
        estimatedNextPayoutAmount: estNextPayoutOv > 0 ? Math.round(estNextPayoutOv * 100) / 100 : undefined,
        nextPayoutDate: nextPayoutIso,
        lifetimeAccruedAmount: lifetimeAccruedOv > 0 ? Math.round(lifetimeAccruedOv * 100) / 100 : undefined,
        interestBearingAmount: hasBearing ? Math.round(bearingOv * 100) / 100 : undefined,
      };
    }
  } catch (ovErr) {
    console.warn("Scalable Overnight query warning:", ovErr);
    failedSections.add("overnight");
    if (cashEvents) failedSections.add("cashEvents");
  }
  return undefined;
}
