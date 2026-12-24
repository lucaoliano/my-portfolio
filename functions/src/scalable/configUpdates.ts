// Scritture condivise tra sincronizzazione completa e rapida: quotazioni e liquidità
import { FieldValue } from "firebase-admin/firestore";
import { ScalableHolding, ScalableOvernight, ScalableSyncSection } from "./types.js";

export interface ScalableQuoteEntry {
  symbol: string;
  shortName: string;
  longName: string;
  regularMarketPrice: number;
  regularMarketChangePercent?: number;
  regularMarketChange?: number;
  hasDailyChange?: boolean;
  ytdChangePercent: number | null;
  isOutdated: boolean;
  marketTime?: string;
  currency: string;
  valuation: number;
  updatedAt: string;
}

export function holdingQuoteEntry(h: ScalableHolding, nowIso: string): ScalableQuoteEntry {
  return {
    symbol: h.isin,
    shortName: h.name,
    longName: h.name,
    regularMarketPrice: h.currentPrice,
    hasDailyChange: h.dailyChangePercent !== undefined,
    ...(h.dailyChangePercent !== undefined ? { regularMarketChangePercent: h.dailyChangePercent } : {}),
    ...(h.dailyChange !== undefined ? { regularMarketChange: h.dailyChange } : {}),
    // Sempre presenti: il documento si aggiorna per unione e un valore vecchio resterebbe
    ytdChangePercent: h.ytdChangePercent ?? null,
    isOutdated: h.isOutdated === true,
    ...(h.marketTime ? { marketTime: h.marketTime } : {}),
    currency: h.currency || "EUR",
    valuation: h.valuation,
    updatedAt: nowIso,
  };
}

/** Campi di liquidità (conto e Overnight). Se una parte non è arrivata si usa l'ultimo valore noto, mai zero. */
export function cashConfigUpdates(input: {
  config: Record<string, unknown>;
  failedSections: Set<ScalableSyncSection>;
  cashBalance: number;
  overnight?: ScalableOvernight;
  buyingPower?: object;
  isDpop: boolean;
}): { updates: Record<string, unknown>; totalCashBalance: number | undefined } {
  const { config, failedSections, overnight, buyingPower, isDpop } = input;
  const previousNumber = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);
  const brokerCash = failedSections.has("limits") ? previousNumber(config.brokerCashBalance) : input.cashBalance;
  const overnightCash = failedSections.has("overnight") ?
    previousNumber(config.overnightBalance) ?? 0 :
    overnight?.balance ?? 0;
  const totalCashBalance = brokerCash === undefined ?
    undefined :
    Math.round((brokerCash + overnightCash) * 100) / 100;

  const updates: Record<string, unknown> = {};
  if (totalCashBalance !== undefined) {
    updates.cashBalance = totalCashBalance;
    updates.brokerCashBalance = brokerCash;
  }
  if (buyingPower) updates.buyingPower = buyingPower;
  if (overnight) {
    updates.overnightBalance = overnight.balance;
    if (overnight.interestRate !== undefined) {
      updates.overnightInterestRate = overnight.interestRate;
      // Popola il tasso stimato solo se l'utente non lo ha già impostato manualmente
      if (config.interestRate === undefined && config.interestPlan !== "custom") {
        updates.interestRate = overnight.interestRate;
      }
    }
    if (overnight.accruedAmount !== undefined) updates.overnightAccruedInterest = overnight.accruedAmount;
    if (overnight.estimatedNextPayoutAmount !== undefined) {
      updates.overnightEstimatedNextPayout = overnight.estimatedNextPayoutAmount;
    }
    if (overnight.nextPayoutDate !== undefined) updates.overnightNextPayoutDate = overnight.nextPayoutDate;
    if (overnight.lifetimeAccruedAmount !== undefined) updates.overnightLifetimeAccrued = overnight.lifetimeAccruedAmount;
    if (overnight.interestBearingAmount !== undefined) {
      updates.overnightInterestBearingAmount = overnight.interestBearingAmount;
    }
  } else if (isDpop && !failedSections.has("overnight")) {
    updates.overnightBalance = FieldValue.delete();
  }
  return { updates, totalCashBalance };
}
