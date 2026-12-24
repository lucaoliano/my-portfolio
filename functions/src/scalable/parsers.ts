import { QuotePerformanceEntry, ScalableGraphQLResponseData } from "../scalableQueries.js";
import { yearToDatePercent } from "../scalableInsights.js";
import {
  ScalableTransactionPayload,
  ScalableWatchlistItemPayload,
  ScalablePortfolioGroupPayload,
  ScalableSavingsPlanPayload,
  ScalablePriceAlertPayload,
  TaxLossBucketPayload,
  RealizedTradePayload,
  ScalableTaxReportPayload,
} from "./types.js";
import { extractOneDayChange } from "./quotes.js";

/**
 * Calculates Italian tax loss buckets (Zainetto Fiscale D.Lgs. 461/97) deterministically from transactions.
 */
export function calculateTaxReportFromTransactions(
  transactions: ScalableTransactionPayload[],
): ScalableTaxReportPayload {
  const currentYear = new Date().getFullYear();
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const sorted = [...transactions].sort((a, b) => {
    const byDate = a.date.slice(0, 10).localeCompare(b.date.slice(0, 10));
    if (byDate !== 0) return byDate;
    return (a.type === "SELL" ? 1 : 0) - (b.type === "SELL" ? 1 : 0);
  });

  const positions = new Map<string, { quantity: number; cost: number }>();
  const realizedTrades: RealizedTradePayload[] = [];
  const buckets = new Map<number, TaxLossBucketPayload>();
  let realizedGainsCurrentYear = 0;
  let realizedLossesCurrentYear = 0;

  for (const tx of sorted) {
    const key = (tx.isin || tx.symbol).toUpperCase();
    const pos = positions.get(key) || { quantity: 0, cost: 0 };
    positions.set(key, pos);
    const fee = Number(tx.fee || 0);
    if (tx.type !== "SELL") {
      pos.quantity += tx.quantity;
      pos.cost += tx.quantity * tx.price + fee;
      continue;
    }
    if (tx.quantity > pos.quantity + 0.000001) {
      positions.set(key, { quantity: 0, cost: 0 });
      continue;
    }
    const costBasis = (pos.cost / pos.quantity) * tx.quantity;
    pos.quantity -= tx.quantity;
    pos.cost -= costBasis;
    const gain = round2(tx.quantity * tx.price - fee - costBasis);
    const year = Number(tx.date.slice(0, 4));
    const isFund = /\b(ETF|FUND)\b/i.test(tx.category || "") || /\b(ETF|UCITS)\b/i.test(tx.name || "");

    if (year === currentYear) {
      if (gain < 0) realizedLossesCurrentYear += -gain;
      else if (!isFund) realizedGainsCurrentYear += gain;
    }
    if (gain < 0) {
      const bucket = buckets.get(year) || {
        yearCreated: year, yearExpires: year + 4, initialAmount: 0, remainingAmount: 0,
        compensatedAmount: 0, isExpiringThisYear: false, status: "ACTIVE" as const,
      };
      bucket.initialAmount = round2(bucket.initialAmount - gain);
      bucket.remainingAmount = round2(bucket.remainingAmount - gain);
      buckets.set(year, bucket);
    } else if (gain > 0 && !isFund) {
      let left = gain;
      const usable = Array.from(buckets.values())
        .filter((b) => b.yearCreated <= year && b.yearExpires >= year && b.remainingAmount > 0.005)
        .sort((a, b) => a.yearCreated - b.yearCreated);
      for (const b of usable) {
        if (left <= 0.005) break;
        const used = Math.min(b.remainingAmount, left);
        b.remainingAmount = round2(b.remainingAmount - used);
        b.compensatedAmount = round2(b.compensatedAmount + used);
        left -= used;
      }
    }

    realizedTrades.push({
      id: `rt_${tx.id}`,
      symbol: tx.symbol,
      name: tx.name,
      date: tx.date,
      quantity: tx.quantity,
      salePrice: tx.price,
      costBasis: round2(costBasis),
      realizedGainOrLoss: gain,
      isLoss: gain < 0,
      category: tx.category || "Azioni",
    });
  }

  const bucketList = Array.from(buckets.values()).map((b) => {
    const status: TaxLossBucketPayload["status"] = b.remainingAmount <= 0.005 ?
      "COMPENSATED" :
      (b.yearExpires < currentYear ? "EXPIRED" : "ACTIVE");
    return { ...b, status, isExpiringThisYear: status === "ACTIVE" && b.yearExpires === currentYear };
  }).sort((a, b) => a.yearCreated - b.yearCreated);
  const active = bucketList.filter((b) => b.status === "ACTIVE");
  const totalActiveLosses = round2(active.reduce((sum, b) => sum + b.remainingAmount, 0));

  return {
    totalActiveLosses,
    potentialTaxSavings: round2(totalActiveLosses * 0.26),
    lossesExpiringThisYear: round2(active.filter((b) => b.isExpiringThisYear).reduce((s, b) => s + b.remainingAmount, 0)),
    realizedGainsCurrentYear: round2(realizedGainsCurrentYear),
    realizedLossesCurrentYear: round2(realizedLossesCurrentYear),
    netRealizedCurrentYear: round2(realizedGainsCurrentYear - realizedLossesCurrentYear),
    buckets: bucketList,
    realizedTrades,
    lastCalculatedAt: new Date().toISOString(),
    source: "calculated",
  };
}

export function parseSavingsPlansFromBrokerData(
  brokerPortfolio: NonNullable<ScalableGraphQLResponseData["account"]>["brokerPortfolio"],
): ScalableSavingsPlanPayload[] {
  const plans: ScalableSavingsPlanPayload[] = [];
  const spItems = brokerPortfolio?.inventory?.items || [];
  for (const item of spItems) {
    const plan = item.inventory?.savingsPlan;
    if (plan && Number(plan.amount) > 0) {
      plans.push({
        id: `sp_${item.isin || "plan"}`,
        symbol: item.isin || "UNKNOWN",
        name: item.name || item.isin || "Piano Scalable",
        amount: Number(plan.amount),
        frequency: (plan.frequency?.toLowerCase() as ScalableSavingsPlanPayload["frequency"]) || "monthly",
        dayOfMonth: Number(plan.dayOfTheMonth || 2),
        nextExecutionDate: plan.nextExecutionDate?.date || "",
        status: "ACTIVE",
      });
    }
  }
  const cryptoCoins = brokerPortfolio?.crypto?.coins || [];
  for (const coin of cryptoCoins) {
    const amt = Number(coin.savingsPlanAmount || 0);
    if (amt > 0 && coin.ticker) {
      plans.push({
        id: `sp_crypto_${coin.ticker.toUpperCase()}`,
        symbol: coin.ticker.toUpperCase(),
        name: coin.name || coin.ticker.toUpperCase(),
        amount: amt,
        frequency: "monthly",
        dayOfMonth: 2,
        nextExecutionDate: "",
        status: "ACTIVE",
      });
    }
  }
  return plans;
}

export function parsePriceAlertsFromBrokerData(
  securityAlertsData: ScalableGraphQLResponseData | undefined,
  cryptoAlertsData?: ScalableGraphQLResponseData,
): ScalablePriceAlertPayload[] {
  const alerts: ScalablePriceAlertPayload[] = [];
  const instruments = securityAlertsData?.account?.brokerPortfolio?.priceAlerts?.itemsPerInstrument || [];
  for (const inst of instruments) {
    for (const item of inst.items || []) {
      alerts.push({
        id: item.id || `sc_alert_${alerts.length}`,
        symbol: item.security?.isin || "UNKNOWN",
        name: item.security?.name || item.security?.isin || "Alert Scalable",
        targetPrice: Number(item.price || 0),
        direction: String(item.direction).toUpperCase().includes("ABOVE") ? "ABOVE" : "BELOW",
        status: item.isActive ? (item.triggeredTimestamp ? "TRIGGERED" : "ACTIVE") : "DISABLED",
        createdAt: new Date().toISOString(),
        ...(item.triggeredTimestamp?.time ? { triggeredAt: item.triggeredTimestamp.time } : {}),
      });
    }
  }
  const cryptoInstruments = cryptoAlertsData?.account?.brokerPortfolio?.crypto?.priceAlerts?.itemsPerInstrument || [];
  for (const inst of cryptoInstruments) {
    for (const item of inst.items || []) {
      alerts.push({
        id: item.id || `sc_crypto_alert_${alerts.length}`,
        symbol: (item.coin?.ticker || "CRYPTO").toUpperCase(),
        name: item.coin?.name || item.coin?.ticker || "Alert Crypto Scalable",
        targetPrice: Number(item.price || 0),
        direction: String(item.direction).toUpperCase().includes("ABOVE") ? "ABOVE" : "BELOW",
        status: item.isActive ? (item.triggeredTimestamp ? "TRIGGERED" : "ACTIVE") : "DISABLED",
        createdAt: new Date().toISOString(),
        ...(item.triggeredTimestamp?.time ? { triggeredAt: item.triggeredTimestamp.time } : {}),
      });
    }
  }
  return alerts;
}

export function parseWatchlistFromBrokerData(
  data: ScalableGraphQLResponseData | undefined,
): ScalableWatchlistItemPayload[] {
  const items = data?.account?.brokerPortfolio?.watchlist?.items || [];
  return items
    .filter((item): item is { isin: string; name?: string; type?: string; quoteTick?: { midPrice?: number; currency?: string; isOutdated?: boolean; performancesByTimeframe?: QuotePerformanceEntry[] } } => Boolean(item.isin))
    .map((item) => {
      const midPrice = Number(item.quoteTick?.midPrice || 0);
      const { dailyChangePercent } = extractOneDayChange(item.quoteTick?.performancesByTimeframe, midPrice);
      const ytdChangePercent = yearToDatePercent(item.quoteTick?.performancesByTimeframe);
      return {
        isin: item.isin.toUpperCase(),
        name: item.name || item.isin,
        type: item.type || "ETF",
        ...(midPrice > 0 ? { currentPrice: Math.round(midPrice * 10000) / 10000 } : {}),
        ...(dailyChangePercent !== undefined ? { dailyChangePercent } : {}),
        ...(ytdChangePercent !== undefined ? { ytdChangePercent } : {}),
        ...(item.quoteTick?.isOutdated === true ? { isOutdated: true } : {}),
        currency: (item.quoteTick?.currency || "EUR").toUpperCase(),
      };
    });
}

export function parsePortfolioGroupsFromBrokerData(
  data: ScalableGraphQLResponseData | undefined,
): ScalablePortfolioGroupPayload[] {
  const items = data?.account?.brokerPortfolio?.inventory?.portfolioGroups?.items || [];
  return items
    .filter((g) => Boolean(g.details?.name))
    .map((g, idx) => {
      const description = g.details?.description?.trim();
      return {
        id: g.details?.id || g.id || `sc_grp_${idx}`,
        name: String(g.details?.name || "").trim(),
        ...(description ? { description } : {}),
        isins: (g.items || [])
          .map((it) => it.isin?.toUpperCase())
          .filter((isin): isin is string => Boolean(isin)),
      };
    })
    .filter((g) => g.name.length > 0);
}
