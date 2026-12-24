export interface TestConnectionData {
  serverUrl?: string;
  apiToken: string;
}

export interface SyncPortfolioData {
  targetGroup?: string;
  forceFullSync?: boolean;
  portfolioId?: string;
  /** "auto" = rapida se quella completa è recente; assente o sconosciuto = completa */
  mode?: "auto" | "full";
}

export interface ForceRefreshData {
  forceRefresh?: boolean;
  portfolioId?: string;
}

export interface ScalableTransactionPayload {
  id: string;
  symbol: string;
  name: string;
  quantity: number;
  price: number;
  date: string; // ISO date
  type: "BUY" | "SELL";
  currency?: string;
  fee?: number;
  taxes?: number;
  isin?: string;
  category?: string;
  needsDetailsLookup?: boolean;
}

export interface ScalableCashEventPayload {
  id: string;
  type: string;
  amount: number;
  currency: string;
  date: string;
  description?: string;
  relatedIsin?: string;
}

// ==========================================
// Classe di attivo (Azioni, Obbligazioni, Materie prime…) proposta da Scalable
// ==========================================

export interface ScalableKeyPair {
  privateKey: string;
  publicJwk: { kty: string; crv: string; x: string; y: string };
}

export interface ScalableRefreshError extends Error {
  isInvalidGrant?: boolean;
  oauthError?: string;
}

export interface ScalableWatchlistItemPayload {
  isin: string;
  name: string;
  type: string;
  currentPrice?: number;
  dailyChangePercent?: number;
  ytdChangePercent?: number;
  isOutdated?: boolean;
  currency?: string;
}

export interface ScalablePortfolioGroupPayload {
  id: string;
  name: string;
  description?: string;
  isins: string[];
}

export interface FixedTermAccountSummary {
  id: string;
  name?: string;
  state: string;
  fixedTerm?: string;
  interestRate?: number;
  effectiveInterestRate?: number;
  totalAmount: number;
  currentAccruedAmount?: number;
  estimatedPayoutAmount?: number;
  autoRenewal?: boolean;
  startDate?: string;
  endDate?: string;
}

/** Parti della sincronizzazione che possono fallire da sole: in quel caso restano validi i dati precedenti. */
export type ScalableSyncSection =
  | "limits"
  | "transactions"
  | "cashEvents"
  | "savingsPlans"
  | "priceAlerts"
  | "overnight"
  | "fixedTerm"
  | "watchlist"
  | "portfolioGroups"
  | "wealth"
  | "retirement";

export interface ScalableSecurityQuote {
  isin: string;
  shortName: string;
  longName: string;
  regularMarketPrice: number;
  regularMarketChangePercent?: number;
  regularMarketChange?: number;
  /** Rendimento da inizio anno, in percentuale */
  ytdChangePercent?: number;
  /** true = Scalable segnala che il prezzo non è aggiornato */
  isOutdated?: boolean;
  currency: string;
  marketTime?: string;
}

export interface ScalableSessionContext {
  keyPair: ScalableKeyPair;
  accountId: string;
  portfolioId: string;
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  sessionId?: string;
}

export interface ScalableSeriesPoint {
  date: string;
  close: number;
}

export interface ScalableCandlePoint {
  time: string;
  endTime: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface ScalableSavingsPlanPayload {
  id: string;
  symbol: string;
  name: string;
  amount: number;
  frequency: "monthly" | "bimonthly" | "quarterly" | "semiannually" | "annually";
  dayOfMonth: number;
  nextExecutionDate: string;
  status: "ACTIVE" | "PAUSED" | "INACTIVE";
  targetAllocationPercent?: number;
}

export interface ScalablePriceAlertPayload {
  id: string;
  symbol: string;
  name: string;
  targetPrice: number;
  direction: "ABOVE" | "BELOW";
  currentPriceAtCreation?: number;
  status: "ACTIVE" | "TRIGGERED" | "DISABLED";
  createdAt?: string;
  triggeredAt?: string;
  note?: string;
}

export interface TaxLossBucketPayload {
  yearCreated: number;
  yearExpires: number;
  initialAmount: number;
  remainingAmount: number;
  compensatedAmount: number;
  isExpiringThisYear: boolean;
  status: "ACTIVE" | "EXPIRED" | "COMPENSATED";
}

export interface RealizedTradePayload {
  id: string;
  symbol: string;
  name: string;
  date: string;
  quantity: number;
  salePrice: number;
  costBasis: number;
  realizedGainOrLoss: number;
  isLoss: boolean;
  category?: string;
}

export interface ScalableTaxReportPayload {
  totalActiveLosses: number;
  potentialTaxSavings: number;
  lossesExpiringThisYear: number;
  realizedGainsCurrentYear: number;
  realizedLossesCurrentYear: number;
  netRealizedCurrentYear: number;
  buckets: TaxLossBucketPayload[];
  realizedTrades: RealizedTradePayload[];
  lastCalculatedAt: string;
  source: "mcp" | "calculated" | "hybrid";
}

export interface ScalableHolding {
  isin: string;
  name: string;
  quantity: number;
  /** Quantità in attesa di esecuzione o regolamento */
  pendingQuantity: number;
  currentPrice: number;
  averagePrice: number;
  valuation: number;
  dailyChangePercent?: number;
  dailyChange?: number;
  ytdChangePercent?: number;
  isOutdated?: boolean;
  marketTime?: string;
  currency: string;
  category: string;
  instrumentType: string | null;
}

export interface ScalableOvernight {
  balance: number;
  interestRate?: number;
  accruedAmount?: number;
  estimatedNextPayoutAmount?: number;
  nextPayoutDate?: string;
  lifetimeAccruedAmount?: number;
  interestBearingAmount?: number;
}
