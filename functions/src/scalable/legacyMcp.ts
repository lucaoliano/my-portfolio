import { HttpsError } from "firebase-functions/v2/https";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { DEFAULT_SCALABLE_MCP_URL, ALLOWED_MCP_HOSTS } from "./config.js";
import {
  ScalableTransactionPayload,
  ScalableSavingsPlanPayload,
  ScalablePriceAlertPayload,
  TaxLossBucketPayload,
  RealizedTradePayload,
  ScalableTaxReportPayload,
} from "./types.js";

/**
 * Creates and connects an MCP Client to Scalable Capital using StreamableHTTP or SSE (Legacy fallback).
 */
export async function createMcpClient(serverUrl: string, apiToken: string): Promise<Client> {
  const url = new URL(serverUrl || DEFAULT_SCALABLE_MCP_URL);
  if (url.protocol !== "https:" || !ALLOWED_MCP_HOSTS.has(url.hostname)) {
    throw new HttpsError("invalid-argument", "Server MCP non consentito.");
  }

  const client = new Client(
    {
      name: "portfolio-finance-backend",
      version: "1.0.0",
    },
    {
      capabilities: {},
    },
  );

  try {
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: {
        headers: {
          "Authorization": `Bearer ${apiToken.trim()}`,
          "Content-Type": "application/json",
        },
      },
    });
    await client.connect(transport);
    return client;
  } catch (httpError) {
    console.warn("StreamableHTTP connection failed, trying SSEClientTransport:", httpError);
    const sseTransport = new SSEClientTransport(url, {
      requestInit: {
        headers: {
          "Authorization": `Bearer ${apiToken.trim()}`,
        },
      },
    });
    await client.connect(sseTransport);
    return client;
  }
}

/**
 * Generates realistic demo transactions for Scalable Capital sandbox mode.
 */
export function getDemoScalableTransactions(): ScalableTransactionPayload[] {
  return [
    {
      id: "sc_demo_tx_1",
      symbol: "SWDA.MI",
      name: "iShares Core MSCI World UCITS ETF",
      quantity: 5,
      price: 88.40,
      date: "2024-01-15T10:30:00.000Z",
      type: "BUY",
      fee: 0,
      category: "Azioni",
    },
    {
      id: "sc_demo_tx_2",
      symbol: "SWDA.MI",
      name: "iShares Core MSCI World UCITS ETF",
      quantity: 5,
      price: 91.20,
      date: "2024-04-15T10:30:00.000Z",
      type: "BUY",
      fee: 0,
      category: "Azioni",
    },
    {
      id: "sc_demo_tx_3",
      symbol: "SWDA.MI",
      name: "iShares Core MSCI World UCITS ETF",
      quantity: 5,
      price: 95.80,
      date: "2024-07-15T10:30:00.000Z",
      type: "BUY",
      fee: 0,
      category: "Azioni",
    },
    {
      id: "sc_demo_tx_4",
      symbol: "CSSPX.MI",
      name: "iShares Core S&P 500 UCITS ETF",
      quantity: 4,
      price: 485.50,
      date: "2024-02-02T14:15:00.000Z",
      type: "BUY",
      fee: 0,
      category: "Azioni",
    },
    {
      id: "sc_demo_tx_5",
      symbol: "CSSPX.MI",
      name: "iShares Core S&P 500 UCITS ETF",
      quantity: 4,
      price: 520.10,
      date: "2024-08-02T14:15:00.000Z",
      type: "BUY",
      fee: 0,
      category: "Azioni",
    },
    {
      id: "sc_demo_tx_6",
      symbol: "XEON.MI",
      name: "Xtrackers II EUR Overnight Rate Swap UCITS ETF",
      quantity: 15,
      price: 140.20,
      date: "2024-03-10T09:00:00.000Z",
      type: "BUY",
      fee: 0,
      category: "Liquidità",
    },
  ];
}

export function getDemoScalableSavingsPlans(): ScalableSavingsPlanPayload[] {
  return [
    {
      id: "sp_swda",
      symbol: "SWDA.MI",
      name: "iShares Core MSCI World UCITS ETF",
      amount: 300,
      frequency: "monthly",
      dayOfMonth: 2,
      nextExecutionDate: "2024-11-02",
      status: "ACTIVE",
      targetAllocationPercent: 60,
    },
    {
      id: "sp_csspx",
      symbol: "CSSPX.MI",
      name: "iShares Core S&P 500 UCITS ETF",
      amount: 150,
      frequency: "monthly",
      dayOfMonth: 2,
      nextExecutionDate: "2024-11-02",
      status: "ACTIVE",
      targetAllocationPercent: 30,
    },
    {
      id: "sp_xeon",
      symbol: "XEON.MI",
      name: "Xtrackers II EUR Overnight Rate Swap UCITS ETF",
      amount: 50,
      frequency: "monthly",
      dayOfMonth: 2,
      nextExecutionDate: "2024-11-02",
      status: "ACTIVE",
      targetAllocationPercent: 10,
    },
  ];
}

export function getDemoScalablePriceAlerts(): ScalablePriceAlertPayload[] {
  return [
    {
      id: "alert_swda_dip",
      symbol: "SWDA.MI",
      name: "iShares Core MSCI World UCITS ETF",
      targetPrice: 94.00,
      direction: "BELOW",
      currentPriceAtCreation: 97.20,
      status: "ACTIVE",
      createdAt: "2024-09-01T08:00:00.000Z",
      note: "Buy dip / Incremento quota PAC",
    },
    {
      id: "alert_csspx_ath",
      symbol: "CSSPX.MI",
      name: "iShares Core S&P 500 UCITS ETF",
      targetPrice: 550.00,
      direction: "ABOVE",
      currentPriceAtCreation: 520.10,
      status: "ACTIVE",
      createdAt: "2024-09-01T08:00:00.000Z",
      note: "Nuovo ATH / Valutazione rebalancing",
    },
    {
      id: "alert_xeon_floor",
      symbol: "XEON.MI",
      name: "Xtrackers II EUR Overnight Rate Swap UCITS ETF",
      targetPrice: 139.80,
      direction: "BELOW",
      currentPriceAtCreation: 140.20,
      status: "ACTIVE",
      createdAt: "2024-08-15T12:00:00.000Z",
      note: "Soglia monitoraggio tassi BCE",
    },
  ];
}

export function getDemoScalableTaxReport(): ScalableTaxReportPayload {
  const currentYear = new Date().getFullYear();
  const buckets: TaxLossBucketPayload[] = [
    {
      yearCreated: currentYear - 3,
      yearExpires: currentYear + 1,
      initialAmount: 250.0,
      remainingAmount: 150.0,
      compensatedAmount: 100.0,
      isExpiringThisYear: false,
      status: "ACTIVE",
    },
    {
      yearCreated: currentYear - 2,
      yearExpires: currentYear + 2,
      initialAmount: 320.0,
      remainingAmount: 290.0,
      compensatedAmount: 30.0,
      isExpiringThisYear: false,
      status: "ACTIVE",
    },
    {
      yearCreated: currentYear - 1,
      yearExpires: currentYear + 3,
      initialAmount: 200.0,
      remainingAmount: 200.0,
      compensatedAmount: 0.0,
      isExpiringThisYear: false,
      status: "ACTIVE",
    },
  ];

  const totalActiveLosses = buckets
    .filter((b) => b.status === "ACTIVE")
    .reduce((sum, b) => sum + b.remainingAmount, 0);

  const potentialTaxSavings = Math.round(totalActiveLosses * 0.26 * 100) / 100;

  const realizedTrades: RealizedTradePayload[] = [
    {
      id: "demo_rt_1",
      symbol: "TSLA",
      name: "Tesla Inc.",
      date: `${currentYear}-02-14T11:20:00.000Z`,
      quantity: 5,
      salePrice: 195.4,
      costBasis: 220.0,
      realizedGainOrLoss: -123.0,
      isLoss: true,
      category: "Azioni",
    },
    {
      id: "demo_rt_2",
      symbol: "NVDA",
      name: "NVIDIA Corp.",
      date: `${currentYear}-05-20T16:45:00.000Z`,
      quantity: 2,
      salePrice: 118.5,
      costBasis: 92.0,
      realizedGainOrLoss: 53.0,
      isLoss: false,
      category: "Azioni",
    },
  ];

  return {
    totalActiveLosses,
    potentialTaxSavings,
    lossesExpiringThisYear: 0,
    realizedGainsCurrentYear: 53.0,
    realizedLossesCurrentYear: 123.0,
    netRealizedCurrentYear: -70.0,
    buckets,
    realizedTrades,
    lastCalculatedAt: new Date().toISOString(),
    source: "mcp",
  };
}
