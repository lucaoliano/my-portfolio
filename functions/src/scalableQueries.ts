import type { ScalableInsightsResponseData } from "./scalableInsights.js";

export const RESOLVE_BROKER_IDS_QUERY = `
  query ResolveBrokerIds($id: ID!) {
    account(id: $id) {
      id
      brokerPortfolios {
        id
        configuration
      }
    }
  }
`;

export const IS_2FA_ON_LOGIN_ENABLED_QUERY = `
  query Is2faOnLoginEnabled($input: Is2faOnLoginEnabledInput!) {
    is2faOnLoginEnabled(input: $input) {
      enabled
      hasApprovedSession
    }
  }
`;

export const START_2FA_ON_LOGIN_MUTATION = `
  mutation Start2faOnLogin($input: Start2faOnLoginInput!) {
    start2faOnLogin(input: $input) {
      mfaSessionId
    }
  }
`;

export const VALIDATE_2FA_ON_LOGIN_MUTATION = `
  mutation Validate2faOnLogin($input: Validate2faOnLoginInput!) {
    validate2faOnLogin(input: $input) {
      status
    }
  }
`;

export const REVOKE_AUTH_ACCESS_TOKEN_MUTATION = `
  mutation revokeAuthAccessToken($input: AuthAccessTokenInput!) {
    revokeAuthAccessToken(input: $input)
  }
`;

export const BROKER_LIMITS_QUERY = `
  query BrokerLimits($accountId: ID!, $portfolioId: ID!) {
    account(id: $accountId) {
      brokerPortfolio(id: $portfolioId) {
        payments {
          buyingPower {
            cashBalance
            liveLimit
            loaned
            pendingBuyOrdersAmount
            pendingSavingsPlanAmount
            estimatedTaxes
            cashAvailableToInvest
            cashAvailableToInvestWithoutCredit
          }
        }
      }
    }
  }
`;

export const BROKER_HOLDINGS_QUERY = `
  query BrokerHoldings(
    $accountId: ID!
    $portfolioId: ID!
    $includeYearToDate: Boolean!
    $quoteSource: MarketDataSource!
  ) {
    account(id: $accountId) {
      brokerPortfolio(id: $portfolioId) {
        inventory {
          items {
            isin
            name
            type
            inventory {
              position {
                filled
                pending
                blocked
                fifoPrice
              }
            }
            portfolioIsinPerformance {
              valuation
              currency
            }
            quoteTick(source: $quoteSource, includeYearToDate: $includeYearToDate) {
              midPrice
              currency
              timestampUtc {
                time
              }
              isOutdated
              performancesByTimeframe {
                timeframe
                performance
                simpleAbsoluteReturn
              }
            }
          }
        }
        crypto {
          coins {
            ticker
            name
            position {
              filled
              sellable
              pending
            }
            inventory {
              isin
              etpSecurity {
                name
                inventory {
                  position {
                    blocked
                    filled
                    pending
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

export const BROKER_TRANSACTIONS_QUERY = `
  query BrokerTransactions(
    $accountId: ID!
    $portfolioId: ID!
    $brokerInput: BrokerTransactionInput!
    $cryptoInput: CryptoTransactionInput!
    $includeSecurities: Boolean!
    $includeCrypto: Boolean!
  ) {
    account(id: $accountId) {
      brokerPortfolio(id: $portfolioId) {
        moreTransactions(input: $brokerInput) @include(if: $includeSecurities) {
          cursor
          total
          transactions {
            __typename
            id
            currency
            type
            status
            isCancellation
            lastEventDateTime
            description
            ... on BrokerSecurityTransactionSummary {
              isin
              securityTransactionType
              quantity
              amount
              side
              limitPrice
              stopPrice
            }
            ... on BrokerCashTransactionSummary {
              relatedIsin
              cashTransactionType
              amount
            }
            ... on BrokerNonTradeSecurityTransactionSummary {
              isin
              nonTradeSecurityTransactionType
              quantity
              amount
            }
            ... on BrokerEltifTransactionSummary {
              isin
              securityTransactionType
              eltifQuantity
              amount
              side
            }
          }
        }
        crypto @include(if: $includeCrypto) {
          moreTransactions(input: $cryptoInput) {
            cursor
            total
            transactions {
              __typename
              id
              currency
              type
              status
              lastEventDateTime
              description
              ... on CryptoSecurityTransactionSummary {
                ticker
                securityTransactionType
                coinQuantity
                quantity
                amount
                side
              }
              ... on CryptoNonTradeSecurityTransactionSummary {
                nonTradeSecurityTransactionType
                coinQuantity
                quantity
                amount
              }
            }
          }
        }
      }
    }
  }
`;

export const BROKER_TRANSACTION_DETAILS_QUERY = `
  query BrokerTransactionDetails($accountId: ID!, $portfolioId: ID!, $transactionId: ID!) {
    account(id: $accountId) {
      brokerPortfolio(id: $portfolioId) {
        transactionDetails(id: $transactionId) {
          __typename
          id
          currency
          type
          lastEventDateTime
          isPending
          isCancellation
          security {
            isin
            name
            type
          }
          ... on BrokerSecurityTransaction {
            side
            status
            averagePrice
            totalAmount
            tradingVenue
            orderKind
            fee
            transactionalFee
            taxes
            tradeTransactionAmounts {
              marketValuation
              taxAmount
              transactionFee
              venueFee
              cryptoSpreadFee
            }
            aggregatedTransactionTaxes {
              totalTax
            }
          }
        }
      }
    }
  }
`;

export const BROKER_SAVINGS_PLANS_QUERY = `
  query BrokerSavingsPlans($accountId: ID!, $portfolioId: ID!) {
    account(id: $accountId) {
      brokerPortfolio(id: $portfolioId) {
        totalSavingsPlanAmount
        inventory {
          items {
            isin
            name
            type
            inventory {
              savingsPlan {
                isin
                amount
                frequency
                dayOfTheMonth
                dynamizationRate
                nextExecutionDate {
                  date
                }
              }
            }
          }
        }
        crypto {
          coins {
            ticker
            name
            savingsPlanAmount
          }
        }
      }
    }
  }
`;

export const BROKER_SAVINGS_PLAN_EX_ANTE_COSTS_QUERY = `
  query BrokerSavingsPlanExAnteCost(
    $accountId: ID!
    $portfolioId: ID!
    $isin: String!
    $frequency: SavingsPlanFrequency!
    $amount: PositiveBigDecimal!
    $venue: TradingVenue!
  ) {
    account(id: $accountId) {
      brokerPortfolio(id: $portfolioId) {
        savingsPlanExAnteCosts(
          input: { isin: $isin, frequency: $frequency, amount: $amount, venue: $venue }
        ) {
          id
          entryCosts {
            productCosts { amount percentage }
            serviceCosts { amount percentage }
            total { amount percentage }
          }
          ongoingCosts {
            productCosts { amount percentage }
            serviceCosts { amount percentage }
            total { amount percentage }
          }
          exitCosts {
            productCosts { amount percentage }
            serviceCosts { amount percentage }
            total { amount percentage }
          }
          fiveYearsCosts { amount percentage }
        }
      }
    }
  }
`;

export const BROKER_PRICE_ALERTS_QUERY = `
  query BrokerPriceAlerts($accountId: ID!, $portfolioId: ID!, $activeOnly: Boolean!) {
    account(id: $accountId) {
      brokerPortfolio(id: $portfolioId) {
        priceAlerts(activeOnly: $activeOnly) {
          itemsPerInstrument {
            items {
              id
              direction
              isActive
              price
              triggeredTimestamp {
                time
              }
              security {
                isin
                name
                type
              }
            }
          }
        }
      }
    }
  }
`;

export const BROKER_CRYPTO_PRICE_ALERTS_QUERY = `
  query BrokerCryptoPriceAlerts($accountId: ID!, $portfolioId: ID!) {
    account(id: $accountId) {
      brokerPortfolio(id: $portfolioId) {
        crypto {
          priceAlerts(activeOnly: false) {
            itemsPerInstrument {
              items {
                id
                direction
                isActive
                price
                triggeredTimestamp {
                  time
                }
                coin {
                  ticker
                  name
                }
              }
            }
          }
        }
      }
    }
  }
`;

export const BROKER_QUOTE_QUERY = `
  query BrokerQuote(
    $accountId: ID!
    $portfolioId: ID!
    $isin: ID!
    $includeYearToDate: Boolean!
    $quoteSource: MarketDataSource!
  ) {
    account(id: $accountId) {
      brokerPortfolio(id: $portfolioId) {
        security(isin: $isin) {
          id
          isin
          name
          type
          quoteTick(source: $quoteSource, includeYearToDate: $includeYearToDate) {
            venue
            midPrice
            bidPrice
            askPrice
            currency
            timestampUtc {
              time
            }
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
  }
`;

export const BROKER_SECURITY_SEARCH_QUERY = `
  query BrokerSecuritySearch(
    $accountId: ID!
    $portfolioId: ID!
    $searchTerm: String!
    $includeYearToDate: Boolean!
    $quoteSource: MarketDataSource!
  ) {
    account(id: $accountId) {
      brokerPortfolio(id: $portfolioId) {
        simpleSecuritySearch(searchTerm: $searchTerm) {
          items {
            isin
            name
            type
            quoteTick(source: $quoteSource, includeYearToDate: $includeYearToDate) {
              midPrice
              currency
              timestampUtc {
                time
              }
            }
          }
        }
      }
    }
  }
`;

export const BROKER_CHART_QUERY = `
  query BrokerChart($isin: String!, $timeFrames: [TimeFrame!]!, $includeYearToDate: Boolean!) {
    timeSeriesBySecurity(
      isin: $isin
      timeFrames: $timeFrames
      includeYearToDate: $includeYearToDate
    ) {
      isin
      timeFrame
      currency
      source
      closingReferencePoint {
        midPrice
        timestampUtc {
          time
        }
      }
      dataPoints {
        midPrice
        timestampUtc {
          time
        }
      }
    }
  }
`;

export const BROKER_PORTFOLIO_CHART_QUERY = `
  query BrokerPortfolioChart($accountId: ID!, $portfolioId: ID!) {
    account(id: $accountId) {
      id
      brokerPortfolio(id: $portfolioId) {
        id
        timeseries(includeYearToDate: true) {
          timeframe
          closingReferencePoint {
            valuation
            absoluteReturn
            timestampUtc { time }
          }
          dataPoints {
            valuation
            absoluteReturn
            timestampUtc { time }
          }
        }
      }
    }
  }
`;

export const DISCOVER_OVERNIGHT_ACCOUNTS_QUERY = `
  query DiscoverOvernightAccounts($accountId: ID!) {
    account(id: $accountId) {
      savingsAccounts {
        __typename
        id
        configuration
        state
      }
    }
  }
`;

export const OVERNIGHT_SUMMARY_QUERY = `
  query OvernightSummary($accountId: ID!, $savingsAccountId: ID!) {
    account(id: $accountId) {
      savingsAccount(id: $savingsAccountId) {
        id
        ... on OvernightSavingsAccount {
          interests {
            currentAccruedAmount
            currentInterestBearingAmount
            depositAccruedLifetimeAmount
            depositInterestRate
            estimatedNextPayoutAmount
            nextPayoutDate {
              epochSecond
            }
          }
          totalAmount
        }
      }
    }
  }
`;

export const OVERNIGHT_TRANSACTIONS_QUERY = `
  query OvernightTransactions(
    $accountId: ID!
    $savingsAccountId: ID!
    $input: SavingsAccountCashTransactionInput!
  ) {
    account(id: $accountId) {
      savingsAccount(id: $savingsAccountId) {
        id
        moreTransactions(input: $input) {
          cursor
          total
          transactions {
            id
            currency
            type
            status
            isCancellation
            lastEventDateTime
            description
            cashTransactionType
            amount
            custodian
            relatedIsin
          }
        }
      }
    }
  }
`;

export const FIXED_TERM_LIST_QUERY = `
  query ListFixedTermAccounts($accountId: ID!) {
    account(id: $accountId) {
      fixedTermSavingsAccounts {
        id
        state
        fixedTerm
        interestRate
        totalAmount
        configuration
        endDate { time }
        personalizations { name }
      }
    }
  }
`;

export const FIXED_TERM_DETAILS_QUERY = `
  query GetFixedTermAccount($accountId: ID!, $fixedTermAccountId: ID!) {
    account(id: $accountId) {
      fixedTermSavingsAccount(id: $fixedTermAccountId) {
        id
        state
        fixedTerm
        interestRate
        effectiveInterestRate
        totalAmount
        currentAccruedAmount
        estimatedPayoutAmount
        autoRenewal
        startDate { time }
        endDate { time }
        personalizations { name }
      }
    }
  }
`;

export const BROKER_WATCHLIST_QUERY = `
  query BrokerWatchlist(
    $accountId: ID!
    $portfolioId: ID!
    $includeYearToDate: Boolean!
    $quoteSource: MarketDataSource!
  ) {
    account(id: $accountId) {
      brokerPortfolio(id: $portfolioId) {
        watchlist {
          items {
            isin
            name
            type
            quoteTick(source: $quoteSource, includeYearToDate: $includeYearToDate) {
              midPrice
              currency
              timestampUtc {
                time
              }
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
    }
  }
`;

export const BROKER_PORTFOLIO_GROUPS_QUERY = `
  query BrokerPortfolioGroups($accountId: ID!, $portfolioId: ID!) {
    account(id: $accountId) {
      brokerPortfolio(id: $portfolioId) {
        inventory {
          portfolioGroups {
            items {
              id
              details {
                id
                name
                description
              }
              savingsPlansAmount
              items {
                id
                isin
                name
                type
              }
            }
          }
        }
      }
    }
  }
`;

export const BROKER_SECURITY_NEWS_QUERY = `
  query BrokerSecurityNews($isin: ID!, $locale: String!) {
    securityNews(isin: $isin, locale: $locale) {
      isin
      shortNewsSummary
      longNewsSummary
      lastUpdated {
        time
      }
      sources {
        id
        headline
        sourceName
        publicationTime {
          time
        }
      }
    }
  }
`;

export const BROKER_CANDLESTICKS_QUERY = `
  query BrokerCandlesticks($isin: String!, $source: MarketDataSource!, $timeFrames: [TimeFrame!]!) {
    candlesticksTimeSeries(isin: $isin, source: $source, timeFrames: $timeFrames) {
      isin
      currency
      source
      candlesticks {
        timeFrame
        dataPoints {
          open
          high
          low
          close
          startTimestamp { time }
          endTimestamp { time }
        }
      }
    }
  }
`;

export interface QuotePerformanceEntry {
  timeframe?: string;
  performance?: number | string;
  simpleAbsoluteReturn?: number | string;
}

export interface ScalableGraphQLResponseData extends ScalableInsightsResponseData {
  revokeAuthAccessToken?: boolean;
  is2faOnLoginEnabled?: { enabled?: boolean; hasApprovedSession?: boolean };
  start2faOnLogin?: { mfaSessionId?: string };
  validate2faOnLogin?: { status?: string };
  securityNews?: {
    isin?: string;
    shortNewsSummary?: string;
    longNewsSummary?: string;
    lastUpdated?: { time?: string };
    sources?: Array<{
      id?: string;
      headline?: string;
      sourceName?: string;
      publicationTime?: { time?: string };
    }>;
  } | null;
  candlesticksTimeSeries?: {
    isin?: string;
    currency?: string;
    source?: string;
    candlesticks?: Array<{
      timeFrame?: string;
      dataPoints?: Array<{
        open?: number | string;
        high?: number | string;
        low?: number | string;
        close?: number | string;
        startTimestamp?: { time?: string };
        endTimestamp?: { time?: string };
      }>;
    }>;
  } | null;
  timeSeriesBySecurity?: Array<{
    isin?: string;
    timeFrame?: string;
    currency?: string;
    source?: string;
    closingReferencePoint?: { midPrice?: number | string; timestampUtc?: { time?: string } };
    dataPoints?: Array<{ midPrice?: number | string; timestampUtc?: { time?: string } }>;
  }>;
  account?: {
    id?: string;
    brokerPortfolios?: Array<{ id?: string; configuration?: string }>;
    wealthPortfolios?: Array<{
      id?: string;
      configuration?: string;
      personalizations?: { name?: string | null } | null;
      portfolioSummary?: { name?: string | null; cancelled?: boolean | null } | null;
    }>;
    savingsAccounts?: Array<{ __typename?: string; id?: string; configuration?: string; state?: string }>;
    savingsAccount?: {
      id?: string;
      totalAmount?: number | string;
      interests?: {
        currentAccruedAmount?: number | string;
        currentInterestBearingAmount?: number | string;
        depositAccruedLifetimeAmount?: number | string;
        depositInterestRate?: number | string;
        estimatedNextPayoutAmount?: number | string;
        nextPayoutDate?: { epochSecond?: number };
      };
      moreTransactions?: {
        cursor?: string;
        total?: number;
        transactions?: Array<{
          id?: string;
          currency?: string;
          type?: string;
          status?: string;
          isCancellation?: boolean;
          lastEventDateTime?: string;
          description?: string;
          cashTransactionType?: string;
          amount?: number | string;
          relatedIsin?: string;
        }>;
      };
    };
    fixedTermSavingsAccounts?: Array<{
      id?: string;
      configuration?: string;
      state?: string;
      fixedTerm?: string;
      interestRate?: number | string;
      totalAmount?: number | string;
      endDate?: { time?: string };
      personalizations?: { name?: string };
    }>;
    fixedTermSavingsAccount?: {
      id?: string;
      state?: string;
      fixedTerm?: string;
      interestRate?: number | string;
      effectiveInterestRate?: number | string;
      totalAmount?: number | string;
      currentAccruedAmount?: number | string;
      estimatedPayoutAmount?: number | string;
      autoRenewal?: boolean;
      startDate?: { time?: string };
      endDate?: { time?: string };
      personalizations?: { name?: string };
    } | null;
    brokerPortfolio?: {
      totalSavingsPlanAmount?: number | string;
      timeseries?: Array<{
        timeframe?: string;
        closingReferencePoint?: {
          valuation?: number | string;
          absoluteReturn?: number | string;
          timestampUtc?: { time?: string };
        };
        dataPoints?: Array<{
          valuation?: number | string;
          absoluteReturn?: number | string;
          timestampUtc?: { time?: string };
        }>;
      }>;
      payments?: {
        buyingPower?: {
          cashBalance?: number | string;
          liveLimit?: number | string;
          loaned?: number | string;
          pendingBuyOrdersAmount?: number | string;
          pendingSavingsPlanAmount?: number | string;
          estimatedTaxes?: number | string;
          cashAvailableToInvest?: number | string;
          cashAvailableToInvestWithoutCredit?: number | string;
        };
      };
      watchlist?: {
        items?: Array<{
          isin?: string;
          name?: string;
          type?: string;
          quoteTick?: {
            midPrice?: number;
            currency?: string;
            timestampUtc?: { time?: string };
            isOutdated?: boolean;
            performancesByTimeframe?: QuotePerformanceEntry[];
          };
        }>;
      };
      inventory?: {
        portfolioGroups?: {
          items?: Array<{
            id?: string;
            details?: { id?: string; name?: string; description?: string };
            savingsPlansAmount?: number | string;
            items?: Array<{ id?: string; isin?: string; name?: string; type?: string }>;
          }>;
        };
        items?: Array<{
          isin?: string;
          name?: string;
          type?: string;
          inventory?: {
            position?: {
              filled?: number;
              pending?: number;
              blocked?: number;
              fifoPrice?: number;
            };
            savingsPlan?: {
              isin?: string;
              amount?: number;
              frequency?: string;
              dayOfTheMonth?: number;
              nextExecutionDate?: {
                date?: string;
              };
            };
          };
          portfolioIsinPerformance?: {
            valuation?: number;
            currency?: string;
          };
          quoteTick?: {
            midPrice?: number;
            currency?: string;
            timestampUtc?: { time?: string };
            isOutdated?: boolean;
            performancesByTimeframe?: QuotePerformanceEntry[];
          };
        }>;
      };
      crypto?: {
        coins?: Array<{
          ticker?: string;
          name?: string;
          savingsPlanAmount?: number | string;
          position?: {
            filled?: number | string;
            sellable?: number | string;
            pending?: number | string;
          };
          inventory?: {
            isin?: string;
            etpSecurity?: {
              name?: string;
              inventory?: {
                position?: {
                  filled?: number | string;
                };
              };
            };
          };
        }>;
        moreTransactions?: {
          cursor?: string;
          total?: number;
          transactions?: Array<{
            __typename?: string;
            id?: string;
            currency?: string;
            type?: string;
            status?: string;
            lastEventDateTime?: string;
            description?: string;
            ticker?: string;
            securityTransactionType?: string;
            nonTradeSecurityTransactionType?: string;
            coinQuantity?: number | string;
            quantity?: number | string;
            amount?: number | string;
            side?: string;
          }>;
        };
        priceAlerts?: {
          itemsPerInstrument?: Array<{
            items?: Array<{
              id?: string;
              direction?: string;
              isActive?: boolean;
              price?: number;
              triggeredTimestamp?: { time?: string };
              coin?: { ticker?: string; name?: string };
            }>;
          }>;
        };
      };
      moreTransactions?: {
        cursor?: string;
        total?: number;
        transactions?: Array<{
          __typename?: string;
          id?: string;
          currency?: string;
          type?: string;
          status?: string;
          isCancellation?: boolean;
          lastEventDateTime?: string;
          description?: string;
          isin?: string;
          securityTransactionType?: string;
          nonTradeSecurityTransactionType?: string;
          quantity?: number;
          eltifQuantity?: number;
          amount?: number;
          side?: string;
          relatedIsin?: string;
          cashTransactionType?: string;
        }>;
      };
      transactionDetails?: {
        __typename?: string;
        id?: string;
        averagePrice?: number | string;
        totalAmount?: number | string;
        fee?: number | string;
        transactionalFee?: number | string;
        taxes?: number | string;
        tradeTransactionAmounts?: {
          transactionFee?: number | string;
          venueFee?: number | string;
          taxAmount?: number | string;
        };
        aggregatedTransactionTaxes?: {
          totalTax?: number | string;
        };
      } | null;
      priceAlerts?: {
        itemsPerInstrument?: Array<{
          items?: Array<{
            id?: string;
            direction?: string;
            isActive?: boolean;
            price?: number;
            triggeredTimestamp?: { time?: string };
            security?: {
              isin?: string;
              name?: string;
              type?: string;
            };
          }>;
        }>;
      };
      security?: {
        id?: string;
        isin?: string;
        name?: string;
        type?: string;
        quoteTick?: {
          venue?: string;
          midPrice?: number;
          bidPrice?: number;
          askPrice?: number;
          currency?: string;
          timestampUtc?: { time?: string };
          isOutdated?: boolean;
          performancesByTimeframe?: QuotePerformanceEntry[];
        } | null;
      } | null;
      simpleSecuritySearch?: {
        items?: Array<{
          isin?: string;
          name?: string;
          type?: string;
          quoteTick?: {
            midPrice?: number;
            currency?: string;
            timestampUtc?: { time?: string };
          } | null;
        }>;
      } | null;
      savingsPlanExAnteCosts?: {
        id?: string;
        entryCosts?: {
          total?: { amount?: number | string; percentage?: number | string };
        };
        ongoingCosts?: {
          productCosts?: { amount?: number | string; percentage?: number | string };
          serviceCosts?: { amount?: number | string; percentage?: number | string };
          total?: { amount?: number | string; percentage?: number | string };
        };
        exitCosts?: {
          total?: { amount?: number | string; percentage?: number | string };
        };
        fiveYearsCosts?: { amount?: number | string; percentage?: number | string };
      } | null;
    };
  };
}
