export interface Transaction {
  id?: string;
  symbol: string;
  name: string;
  quantity: number;
  purchasePrice: number;
  date: string; // ISO String
  type?: 'BUY' | 'SELL';
  group?: string; // Legacy single group
  groups?: string[]; // New multiple groups
  portfolioId?: string; // ID del portafoglio (default: 'default')
  source?: string; // e.g. 'scalable_mcp'
  externalId?: string;
  currency?: string;
  isin?: string;
  /** Deposito Scalable da cui arriva il movimento; assente sui movimenti manuali o precedenti */
  scalablePortfolioId?: string;
  /** Commissioni in euro */
  fee?: number;
  taxes?: number;
  /** Euro per 1 unità della valuta della transazione, al giorno dell'operazione (solo valute estere) */
  fxRate?: number;
  lastSyncedAt?: string;
}

export interface AggregatedAsset {
  symbol: string;
  name: string;
  totalQuantity: number;
  averagePrice: number;
  totalInvested: number;
  currentPrice: number;
  currentTotalValue: number;
  profitOrLoss: number; // absolute value
  profitOrLossPercent: number; // percentage
  dailyChange: number; // absolute daily change
  dailyChangePercent: number; // percentage daily change
  currency: string;
  category?: string;
  annualizedReturn?: number | null;
  isAnnualizedExtrapolated?: boolean;
  /** false = nessuna quotazione: il titolo è valutato al prezzo medio di carico */
  hasPrice: boolean;
  /** false = la quotazione non riporta la variazione di oggi (es. prezzi Scalable) */
  hasDailyChange: boolean;
  /** Valore della posizione in euro; null se la valuta è estera e manca il cambio */
  valueInBase?: number | null;
  /** Solo valute estere: guadagno in euro (null se manca il cambio degli acquisti) */
  profitOrLossEur?: number | null;
  /** Solo valute estere: parte del guadagno in euro dovuta al cambio */
  fxEffectEur?: number | null;
  /** Variazione di oggi stimata (percentuale Yahoo applicata al prezzo Scalable) */
  dailyChangeEstimated?: boolean;
  /** Ora di mercato dell'ultimo prezzo, se nota (ISO) */
  marketTime?: string;
  /** ID del portafoglio a cui appartiene la posizione */
  portfolioId?: string;
  /** Nome del portafoglio a cui appartiene la posizione */
  portfolioName?: string;
}

/** Quanti titoli contribuiscono a un dato aggregato (es. variazione di oggi). */
export interface Coverage {
  withData: number;
  total: number;
}

export interface GroupedPortfolio {
  groupName: string;
  portfolioId?: string;
  portfolioName?: string;
  totalInvested: number;
  currentTotalValue: number;
  profitOrLoss: number;
  profitOrLossPercent: number;
  dailyChange: number;
  dailyChangePercent: number;
  assets: AggregatedAsset[];
  annualizedReturn?: number | null;
  isAnnualizedExtrapolated?: boolean;
  dailyCoverage: Coverage;
  /** Titoli del gruppo senza quotazione (valutati al costo) */
  missingPriceCount: number;
  /** Titoli in valuta estera senza cambio disponibile, esclusi dai totali */
  fxMissingCount: number;
  /** La variazione di oggi del gruppo include stime */
  dailyEstimated: boolean;
}

export type RootStackParamList = {
  Login: undefined;
  Portfolio: undefined;
  Search: undefined;
  ManageGroups: undefined;
  ManagePortfolios: undefined;
  AddTransaction: { symbol: string; name: string };
  AssetDetails: { symbol: string; name: string; currentPrice: number; dailyChange: number; dailyChangePercent: number; currency: string; groupName: string };
  EditTransaction: { id: string; symbol: string; name: string; quantity: number; purchasePrice: number; date: string; groups: string[]; type?: 'BUY' | 'SELL' };
  ChangeGroupModal: { transactionId: string; symbol: string; currentGroups: string[] };
};

export interface Portfolio {
  id: string;
  name: string;
  isDefault?: boolean;
  createdAt?: string;
  description?: string;
  /** Gruppi configurati per questo portafoglio */
  groups?: string[];
  /** Gruppo predefinito per nuove transazioni */
  defaultGroup?: string;
}

export interface UserSettings {
  groups: string[];
  defaultGroup: string;
  portfolios?: Portfolio[];
  defaultPortfolioId?: string;
  scalableQuoteSource?: 'CONSOLIDATED' | 'MUNC' | 'SEIX' | 'XVES';
}

export interface ScalableFixedTermAccount {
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

export interface ScalablePortfolioChartSeries {
  timeframe?: string;
  closingReferencePoint?: {
    valuation?: number | string;
    absoluteReturn?: number | string;
    timestampUtc?: { time?: string };
  };
  dataPoints?: {
    valuation?: number | string;
    absoluteReturn?: number | string;
    timestampUtc?: { time?: string };
  }[];
}

/** Portafoglio gestito Scalable Wealth, valori in euro */
export interface ScalableWealthPortfolio {
  id: string;
  name: string;
  valuation?: number;
  absoluteReturn?: number;
  returnPercent?: number;
  asOf?: string;
}

export interface ScalableRetirementAccount extends ScalableWealthPortfolio {
  /** true = apertura in corso, nessun saldo disponibile */
  opening?: boolean;
  currency?: string;
  /** Mesi "AAAA-MM" */
  payoutStart?: string;
  payoutEnd?: string;
}

export interface ScalablePerformanceEntry {
  year: number;
  /** 1-12 per i mesi, 1-4 per i trimestri, assente per gli anni */
  period?: number;
  percent: number;
}

/** Rendimenti di un titolo per periodo, dal più recente */
export interface ScalablePerformanceMatrix {
  isin: string;
  monthly: ScalablePerformanceEntry[];
  quarterly: ScalablePerformanceEntry[];
  yearly: ScalablePerformanceEntry[];
}

/** Titolo la cui quantità nell'app non coincide con quella dichiarata da Scalable */
export interface ScalablePositionMismatch {
  isin: string;
  name: string;
  appQuantity: number;
  scalableQuantity: number;
}

export interface ScalableMcpConfig {
  enabled: boolean;
  serverUrl: string; // e.g. 'https://mcp.scalable.capital/mcp'
  // Le credenziali restano lato server (portfolios/{uid}/private): il client vede solo questi flag
  hasApiToken?: boolean;
  hasRefreshToken?: boolean;
  tokenExpiresAt?: string;
  /** Emissione dei token al login: non cambia con i rinnovi, assente sui collegamenti precedenti */
  sessionStartedAt?: string;
  readOnly: boolean;
  status: 'disconnected' | 'connected' | 'error' | 'expired';
  lastTestedAt?: string;
  lastSyncedAt?: string;
  errorMessage?: string;
  autoSync?: boolean;
  cashBalance?: number;
  brokerCashBalance?: number;
  overnightBalance?: number;
  overnightInterestRate?: number;
  overnightAccruedInterest?: number;
  overnightEstimatedNextPayout?: number;
  overnightNextPayoutDate?: string;
  overnightLifetimeAccrued?: number;
  overnightInterestBearingAmount?: number;
  fixedTermBalance?: number;
  fixedTermAccounts?: ScalableFixedTermAccount[];
  wealthPortfolios?: ScalableWealthPortfolio[];
  retirementAccounts?: ScalableRetirementAccount[];
  selectedPortfolioId?: string;
  availablePortfolioIds?: string[];
  /** Deposito dell'ultima sincronizzazione completa riuscita */
  syncedPortfolioId?: string;
  lastFullSyncAt?: string;
  positionMismatches?: ScalablePositionMismatch[];
  syncPortfolioGroups?: boolean;
  buyingPower?: {
    cashAvailableToInvest?: number;
    pendingBuyOrdersAmount?: number;
    pendingSavingsPlanAmount?: number;
    estimatedTaxes?: number;
    loaned?: number;
  };
  syncedTransactionsCount?: number;
  interestRate?: number;
  interestPlan?: 'free' | 'prime' | 'prime_plus' | 'custom';
  includeCashInTotal?: boolean;
  priceAlertsCount?: number;
  taxLossesTotal?: number;
}

export interface IntegrationSummary {
  id: string;
  name: string;
  protocol: string;
  status: 'connected' | 'disconnected' | 'error' | 'coming_soon';
  description: string;
  isComingSoon?: boolean;
  route?: string;
}

export interface ScalableSavingsPlan {
  id: string;
  symbol: string;
  name: string;
  amount: number;
  frequency: 'monthly' | 'bimonthly' | 'quarterly' | 'semiannually' | 'annually';
  dayOfMonth: number;
  nextExecutionDate: string;
  status: 'ACTIVE' | 'PAUSED' | 'INACTIVE';
  targetAllocationPercent?: number;
}

export interface ScalableSavingsPlansDoc {
  plans: ScalableSavingsPlan[];
  totalMonthlyAmount: number;
  updatedAt: string;
}

export interface ScalableSavingsPlanCosts {
  entryCostAmount: number | null;
  entryCostPercent: number | null;
  ongoingProductPercent: number | null;
  ongoingServicePercent: number | null;
  ongoingTotalPercent: number | null;
  exitCostAmount: number | null;
  fiveYearsCostAmount: number | null;
  fiveYearsCostPercent: number | null;
}

export interface ScalablePriceAlert {
  id: string;
  symbol: string;
  name: string;
  targetPrice: number;
  direction: 'ABOVE' | 'BELOW';
  currentPriceAtCreation?: number;
  status: 'ACTIVE' | 'TRIGGERED' | 'DISABLED';
  createdAt?: string;
  triggeredAt?: string;
  note?: string;
}

export interface ScalablePriceAlertsDoc {
  alerts: ScalablePriceAlert[];
  updatedAt: string;
}

export interface ScalableWatchlistItem {
  isin: string;
  name: string;
  type: string;
  currentPrice?: number;
  dailyChangePercent?: number;
  ytdChangePercent?: number;
  isOutdated?: boolean;
  currency?: string;
}

export interface ScalableWatchlistDoc {
  items: ScalableWatchlistItem[];
  updatedAt: string;
}

export interface ScalablePortfolioGroup {
  id: string;
  name: string;
  description?: string;
  isins: string[];
}

export interface ScalablePortfolioGroupsDoc {
  groups: ScalablePortfolioGroup[];
  updatedAt: string;
}

export interface ScalableCashEvent {
  id: string;
  type: string;
  amount: number;
  currency: string;
  date: string;
  description?: string;
  relatedIsin?: string;
}

export interface ScalableCashEventsDoc {
  events: ScalableCashEvent[];
  dividendsTotal: number;
  interestTotal: number;
  taxesTotal: number;
  depositsTotal: number;
  withdrawalsTotal: number;
  updatedAt: string;
}

export interface ScalableSecurityNews {
  isin: string;
  shortSummary: string | null;
  longSummary: string | null;
  lastUpdated: string | null;
  sources: {
    id: string;
    headline: string;
    sourceName: string;
    publishedAt: string | null;
  }[];
}

export interface TaxLossBucket {
  yearCreated: number;
  yearExpires: number;
  initialAmount: number;
  remainingAmount: number;
  compensatedAmount: number;
  isExpiringThisYear: boolean;
  status: 'ACTIVE' | 'EXPIRED' | 'COMPENSATED';
}

/**
 * Come si comporta un guadagno ai fini fiscali:
 * - diversi: azioni, ETC/ETN, certificati… compensa le minusvalenze
 * - capitale: ETF e fondi; il guadagno non compensa (le perdite invece entrano nello zainetto)
 * - stato: titoli di Stato, contano per il 48,08%
 */
export type TaxTreatment = 'diversi' | 'capitale' | 'stato';

export interface RealizedTrade {
  id: string;
  symbol: string;
  name: string;
  date: string;
  quantity: number;
  salePrice: number;
  /** Costo fiscale totale in euro (costo medio ponderato × quantità, commissioni incluse) */
  costBasis: number;
  /** Incasso netto in euro (commissioni di vendita escluse) */
  proceeds?: number;
  realizedGainOrLoss: number;
  isLoss: boolean;
  category?: string;
  treatment?: TaxTreatment;
  currency?: string;
}

/** Vendita lasciata fuori dal calcolo, con il motivo */
export interface ExcludedTrade {
  id: string;
  symbol: string;
  name: string;
  date: string;
  quantity: number;
  reason: 'fx' | 'uncovered';
}

export interface ScalableTaxReport {
  totalActiveLosses: number;
  potentialTaxSavings: number;
  lossesExpiringThisYear: number;
  /** Plusvalenze dell'anno che possono usare lo zainetto (redditi diversi) */
  realizedGainsCurrentYear: number;
  realizedLossesCurrentYear: number;
  netRealizedCurrentYear: number;
  /** Guadagni dell'anno da ETF e fondi: redditi di capitale, non compensano */
  fundGainsCurrentYear?: number;
  buckets: TaxLossBucket[];
  realizedTrades: RealizedTrade[];
  excludedTrades?: ExcludedTrade[];
  lastCalculatedAt: string;
  source: 'mcp' | 'calculated' | 'hybrid';
}

/** Zainetto di un intermediario: nel regime amministrato le minusvalenze restano presso chi le ha generate */
export interface BrokerTaxReport {
  /** 'scalable' oppure 'manual:{portafoglio}' */
  id: string;
  brokerId: 'scalable' | 'manual';
  label: string;
  /** Nome breve per il selettore */
  shortLabel: string;
  report: ScalableTaxReport;
}

export interface TaxOptimizationTip {
  id: string;
  type: 'EXPIRING_LOSSES' | 'HARVESTING_OPPORTUNITY' | 'COMPENSATION_RULE' | 'INFO';
  title: string;
  description: string;
  impactEur?: number;
  priority: 'HIGH' | 'MEDIUM' | 'LOW';
}

