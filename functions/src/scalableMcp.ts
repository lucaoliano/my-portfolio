// Punto d'ingresso dell'integrazione Scalable: l'implementazione è nei moduli in ./scalable/
export type {
  ScalableCashEventPayload,
  ScalableWatchlistItemPayload,
  ScalablePortfolioGroupPayload,
  FixedTermAccountSummary,
  ScalableSyncSection,
  ScalableSecurityQuote,
  ScalableSessionContext,
  ScalableSeriesPoint,
  ScalableCandlePoint,
  ScalableSavingsPlanPayload,
  ScalablePriceAlertPayload,
  TaxLossBucketPayload,
  RealizedTradePayload,
  ScalableTaxReportPayload,
} from "./scalable/types.js";
export {
  deriveAssetClass,
} from "./scalable/categories.js";
export {
  createDpopProof,
} from "./scalable/oauth.js";
export {
  validateScalableJwtClaims,
  verifyJwtSignatureWithJwks,
  verifyScalableAccessToken,
} from "./scalable/tokens.js";
export type {
  JwkKey,
} from "./scalable/tokens.js";
export {
  persistRotatedSession,
} from "./scalable/session.js";
export {
  refreshScalableToken,
} from "./scalable/client.js";
export {
  personalIds,
  resolveScalableSessionContext,
} from "./scalable/account.js";
export {
  readUserScalableQuoteSource,
  fetchScalableSecurityQuotes,
  searchScalableSecurities,
  fetchScalableCandlesticks,
  fetchScalableIsinSeries,
} from "./scalable/quotes.js";
export type {
  ScalableQuoteSource,
  ScalableCandlestickTimeFrame,
} from "./scalable/quotes.js";
export {
  fetchScalablePortfolioViaGraphQL,
} from "./scalable/portfolio.js";
export {
  getScalableChart,
  getScalableSavingsPlans,
  getScalablePriceAlerts,
  getScalableTaxReport,
  getScalableWatchlist,
  getScalableSecurityNews,
  getScalablePerformanceMatrix,
  getScalableSavingsPlanCosts,
} from "./scalable/callables.js";
export {
  testScalableMcp,
  refreshScalableSession,
  disconnectScalableAccount,
  secureScalableConfig,
  deleteUserAccount,
} from "./scalable/lifecycle.js";
export {
  syncScalablePortfolio,
  syncScalableForUser,
} from "./scalable/sync.js";
export {
  startScalableDeviceAuth,
  pollScalableDeviceAuth,
  cancelScalableDeviceAuth,
} from "./scalable/deviceAuth.js";
