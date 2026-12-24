/**
 * Funzioni di lettura introdotte da scalable-cli 1.4 e 1.5: quotazioni in blocco, rendimenti per periodo,
 * portafogli Wealth e conti previdenza. Qui solo query e interpretazione delle risposte.
 */
import type { QuotePerformanceEntry } from "./scalableQueries.js";

/** Limite della CLI per una singola richiesta */
export const MAX_BATCH_QUOTE_ISINS = 100;

// Come la query della CLI, più performancesByTimeframe per avere anche la variazione del giorno
export const BATCH_QUOTES_QUERY = `
  query Quotes($isins: [ID!]!, $quoteSource: MarketDataSource!) {
    financialInstruments(isins: $isins) {
      items {
        isin
        name
        type
        quoteTick(source: $quoteSource, includeYearToDate: true) {
          isin
          venue
          midPrice
          bidPrice
          askPrice
          currency
          timestampUtc { time }
          isOutdated
          performancesByTimeframe {
            timeframe
            performance
            simpleAbsoluteReturn
          }
        }
      }
    }
  }
`;

export const PERFORMANCE_MATRIX_QUERY = `
  query BrokerPerformanceMatrix(
    $isin: ID!
    $source: MarketDataSource!
    $granularity: FinancialInstrumentPerformanceGranularity
  ) {
    financialInstruments(isins: [$isin]) {
      items {
        isin
        performanceMatrix(source: $source, granularity: $granularity) {
          isin
          source
          currency
          performances {
            granularity
            performances {
              year
              absolutePerformance
              relativePerformance
              ... on FinancialInstrumentQuarterlyPerformance { quarter: period }
              ... on FinancialInstrumentMonthlyPerformance { month: period }
            }
          }
        }
      }
    }
  }
`;

export const WEALTH_PORTFOLIOS_QUERY = `
  query WealthPortfolios($accountId: ID!) {
    account(id: $accountId) {
      id
      wealthPortfolios {
        configuration
        id
        personalizations { name }
        portfolioSummary { name cancelled invested portfolioType accountOpeningStatus }
      }
    }
  }
`;

export const WEALTH_OVERVIEW_QUERY = `
  query WealthOverview($portfolioId: ID!) {
    portfolioOverview(id: $portfolioId) {
      realTimeValuation {
        dateTime
        valuation
        absoluteReturn
        simpleRateOfReturn
        timeWeightedReturn
      }
    }
  }
`;

export const RETIREMENT_PRODUCTS_QUERY = `
  query RetirementProducts($personId: ID!) {
    productList(personId: $personId) {
      single(productTypes: [STANDARD_RETIREMENT, SELF_DIRECTED_RETIREMENT]) {
        id
        type
        configuration
        name
        state
        accountOpeningStatus
        productOffering { displayName }
      }
    }
  }
`;

const RETIREMENT_FIELDS = `
  performance {
    summary {
      currency
      valuation
      timestampUtc { time }
      returnsOverTime { timeframe absoluteReturn relativeReturn }
    }
  }
  withdrawalPlan { phase payoutStart payoutEnd }
`;

export const RETIREMENT_OVERVIEW_QUERY = `
  query RetirementOverview($productId: ID!) {
    product(id: $productId) {
      id
      __typename
      configuration
      state
      accountOpeningStatus
      ... on StandardRetirementProduct { ${RETIREMENT_FIELDS} }
      ... on SelfDirectedRetirementProduct { ${RETIREMENT_FIELDS} }
    }
  }
`;

type Decimal = number | string | null;

export interface BatchQuoteInstrument {
  isin?: string;
  name?: string;
  type?: string;
  quoteTick?: {
    midPrice?: Decimal;
    currency?: string;
    timestampUtc?: { time?: string };
    isOutdated?: boolean;
    performancesByTimeframe?: QuotePerformanceEntry[];
  } | null;
  performanceMatrix?: {
    isin?: string;
    currency?: string;
    performances?: Array<{
      granularity?: string;
      performances?: Array<{
        year?: number;
        month?: string;
        quarter?: string;
        absolutePerformance?: Decimal;
        relativePerformance?: Decimal;
      }>;
    }>;
  } | null;
}

/** Campi di primo livello usati da queste query, aggiunti a ScalableGraphQLResponseData */
export interface ScalableInsightsResponseData {
  financialInstruments?: { items?: BatchQuoteInstrument[] } | null;
  portfolioOverview?: {
    realTimeValuation?: {
      dateTime?: string;
      valuation?: Decimal;
      absoluteReturn?: Decimal;
      simpleRateOfReturn?: Decimal;
      timeWeightedReturn?: Decimal;
    } | null;
  } | null;
  productList?: {
    single?: Array<{
      id?: string;
      type?: string;
      configuration?: string;
      name?: string | null;
      state?: string;
      accountOpeningStatus?: string;
      productOffering?: { displayName?: string | null } | null;
    }>;
  } | null;
  product?: {
    id?: string;
    configuration?: string;
    performance?: {
      summary?: {
        currency?: string;
        valuation?: Decimal;
        timestampUtc?: { time?: string };
        returnsOverTime?: Array<{ timeframe?: string; absoluteReturn?: Decimal; relativeReturn?: Decimal }>;
      };
    } | null;
    withdrawalPlan?: { phase?: string; payoutStart?: string; payoutEnd?: string } | null;
  } | null;
}

/** Numero finito o undefined: null e stringhe vuote non devono diventare zero. */
function decimal(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/** Scalable esprime i rendimenti come rapporto: 0,05 = 5%. */
function ratioToPercent(value: unknown): number | undefined {
  const n = decimal(value);
  return n === undefined ? undefined : Math.round(n * 100 * 10000) / 10000;
}

/** Toglie i campi undefined, che Firestore rifiuta. */
function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

export function yearToDatePercent(performances: QuotePerformanceEntry[] | undefined): number | undefined {
  return ratioToPercent(performances?.find((p) => p.timeframe === "YEAR_TO_DATE")?.performance);
}

export interface PerformanceMatrixEntry {
  year: number;
  /** 1-12 per i mesi, 1-4 per i trimestri, assente per gli anni */
  period?: number;
  percent: number;
}

export interface PerformanceMatrix {
  isin: string;
  monthly: PerformanceMatrixEntry[];
  quarterly: PerformanceMatrixEntry[];
  yearly: PerformanceMatrixEntry[];
}

const MONTHS = [
  "JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE",
  "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER",
];
const QUARTERS = ["Q1", "Q2", "Q3", "Q4"];

/** Rendimenti per periodo, dal più recente. null se Scalable non li ha per questo titolo. */
export function parsePerformanceMatrix(
  data: ScalableInsightsResponseData | undefined,
  isin: string,
): PerformanceMatrix | null {
  const items = data?.financialInstruments?.items;
  if (!Array.isArray(items)) throw new Error("Scalable GraphQL: rendimenti assenti nella risposta.");
  const matrix = items.find((i) => i.isin?.toUpperCase() === isin)?.performanceMatrix;
  if (!matrix) return null;

  const read = (granularity: string, field?: "month" | "quarter", names: string[] = []) => {
    const group = matrix.performances?.find((g) => g.granularity === granularity);
    const entries: PerformanceMatrixEntry[] = [];
    for (const e of group?.performances || []) {
      const percent = ratioToPercent(e.relativePerformance);
      const period = field ? names.indexOf(String(e[field] || "").toUpperCase()) + 1 : undefined;
      if (percent === undefined || !Number.isInteger(e.year) || period === 0) continue;
      entries.push(compact({ year: e.year as number, period, percent }));
    }
    return entries.sort((a, b) => b.year - a.year || (b.period || 0) - (a.period || 0));
  };

  const result = {
    isin,
    monthly: read("MONTHLY", "month", MONTHS),
    quarterly: read("QUARTERLY", "quarter", QUARTERS),
    yearly: read("YEARLY"),
  };
  return result.monthly.length + result.quarterly.length + result.yearly.length > 0 ? result : null;
}

export interface WealthPortfolioSummary {
  id: string;
  name: string;
  /** In euro; assente se Scalable non ha una valutazione */
  valuation?: number;
  absoluteReturn?: number;
  returnPercent?: number;
  asOf?: string;
}

/** Solo portafogli personali e non chiusi, come per il broker. */
export function parseWealthPortfolios(account: {
  wealthPortfolios?: Array<{
    id?: string;
    configuration?: string;
    personalizations?: { name?: string | null } | null;
    portfolioSummary?: { name?: string | null; cancelled?: boolean | null } | null;
  }>;
} | undefined): Array<{ id: string; name: string }> {
  if (!Array.isArray(account?.wealthPortfolios)) {
    throw new Error("Scalable GraphQL: portafogli Wealth assenti nella risposta.");
  }
  return account.wealthPortfolios
    .filter((p) => p.id && p.configuration === "SINGLE" && p.portfolioSummary?.cancelled !== true)
    .map((p) => ({
      id: p.id as string,
      name: p.personalizations?.name?.trim() || p.portfolioSummary?.name?.trim() || "Portafoglio Wealth",
    }));
}

export function parseWealthOverview(
  data: ScalableInsightsResponseData | undefined,
  portfolio: { id: string; name: string },
): WealthPortfolioSummary {
  if (!data?.portfolioOverview) throw new Error("Scalable GraphQL: valutazione Wealth assente nella risposta.");
  const v = data.portfolioOverview.realTimeValuation;
  return compact({
    ...portfolio,
    valuation: decimal(v?.valuation),
    absoluteReturn: decimal(v?.absoluteReturn),
    returnPercent: ratioToPercent(v?.timeWeightedReturn) ?? ratioToPercent(v?.simpleRateOfReturn),
    asOf: v?.dateTime || undefined,
  });
}

export interface RetirementAccountSummary {
  id: string;
  name: string;
  /** true = apertura ancora in corso, nessun saldo disponibile */
  opening?: boolean;
  /** Valore totale, liquidità inclusa */
  valuation?: number;
  currency?: string;
  absoluteReturn?: number;
  returnPercent?: number;
  asOf?: string;
  /** Mesi "AAAA-MM" */
  payoutStart?: string;
  payoutEnd?: string;
}

const CLOSED_RETIREMENT_STATES = new Set(["ABANDONED", "CANCELLED_BY_USER", "FULLY_CANCELLED", "CANCELLATION_FINISHED"]);

export function parseRetirementProducts(
  data: ScalableInsightsResponseData | undefined,
): Array<{ id: string; name: string; opening?: boolean }> {
  const products = data?.productList?.single;
  if (!Array.isArray(products)) throw new Error("Scalable GraphQL: conti previdenza assenti nella risposta.");
  return products
    .filter((p) => p.id && p.configuration === "SINGLE" && !CLOSED_RETIREMENT_STATES.has(String(p.state)))
    .map((p) => compact({
      id: p.id as string,
      name: p.name?.trim() || p.productOffering?.displayName?.trim() || "Conto previdenza",
      opening: p.accountOpeningStatus === "PENDING_ACCOUNT_OPENING" ? true : undefined,
    }));
}

export function parseRetirementOverview(
  data: ScalableInsightsResponseData | undefined,
  account: { id: string; name: string },
): RetirementAccountSummary {
  const product = data?.product;
  if (product?.id !== account.id || product.configuration !== "SINGLE") {
    throw new Error("Scalable GraphQL: dettaglio previdenza assente nella risposta.");
  }
  const summary = product.performance?.summary;
  const returns = summary?.returnsOverTime || [];
  const total = returns.find((r) => r.timeframe === "SINCE_BUY") || returns.find((r) => r.timeframe === "MAX");
  return compact({
    ...account,
    valuation: decimal(summary?.valuation),
    currency: summary?.currency || undefined,
    absoluteReturn: decimal(total?.absoluteReturn),
    returnPercent: ratioToPercent(total?.relativeReturn),
    asOf: summary?.timestampUtc?.time || undefined,
    payoutStart: product.withdrawalPlan?.payoutStart || undefined,
    payoutEnd: product.withdrawalPlan?.payoutEnd || undefined,
  });
}
