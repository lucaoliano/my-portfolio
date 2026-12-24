// Confronto tra le quantità risultanti dai movimenti e le posizioni dichiarate da Scalable
import { ExistingTxDoc, knownDocIsin } from "./reconcile.js";
import { ScalableHolding } from "./types.js";

export interface PositionMismatch {
  isin: string;
  name: string;
  appQuantity: number;
  scalableQuantity: number;
}

/** Sotto questa differenza si tratta di arrotondamenti sulle frazioni di quota. */
const QUANTITY_TOLERANCE = 0.0001;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** Solo segnalazione: le quantità non vengono mai corrette in automatico. */
export function computePositionMismatches(input: {
  docs: ExistingTxDoc[];
  holdings: ScalableHolding[];
  assets: Map<string, Record<string, unknown>>;
  portfolioId?: string;
  /** ISIN degli ETP che rappresentano le criptovalute: unità non confrontabili */
  cryptoIsins: string[];
}): PositionMismatch[] {
  const { docs, holdings, assets, portfolioId } = input;
  const crypto = new Set(input.cryptoIsins);
  for (const h of holdings) {
    if (/CRYPTO/i.test(h.instrumentType || "")) crypto.add(h.isin);
  }

  const app = new Map<string, { quantity: number; name: string }>();
  for (const d of docs) {
    if (d.source !== "scalable_mcp") continue;
    // Stessa regola della vista nell'app: si escludono solo i documenti di un altro deposito
    if (portfolioId && d.scalablePortfolioId && d.scalablePortfolioId !== portfolioId) continue;
    const isin = knownDocIsin(d, assets);
    if (!isin) continue;
    // Una moneta venduta del tutto può sparire dall'elenco delle posizioni: la riconosce l'id del movimento
    if (d.externalId?.startsWith("crypto_")) crypto.add(isin);
    const entry = app.get(isin) || { quantity: 0, name: d.name || isin };
    entry.quantity += ((d.type || "BUY").toUpperCase() === "SELL" ? -1 : 1) * Number(d.quantity || 0);
    app.set(isin, entry);
  }

  const held = new Map(holdings.map((h) => [h.isin, h]));
  const result: PositionMismatch[] = [];
  for (const isin of new Set([...held.keys(), ...app.keys()])) {
    if (crypto.has(isin)) continue;
    const holding = held.get(isin);
    const appQuantity = round6(app.get(isin)?.quantity || 0);
    const scalableQuantity = round6(holding?.quantity || 0);
    // Con ordini in attesa i movimenti possono già comprenderli oppure no, in entrambi i versi
    const slack = Math.abs(holding?.pendingQuantity || 0) + QUANTITY_TOLERANCE;
    if (Math.abs(appQuantity - scalableQuantity) <= slack) continue;
    result.push({ isin, name: holding?.name || app.get(isin)!.name, appQuantity, scalableQuantity });
  }
  return result.sort((a, b) => a.name.localeCompare(b.name) || a.isin.localeCompare(b.isin));
}

/** Impronta delle quantità possedute, salvata a ogni sincronizzazione completa. */
export function holdingsSnapshot(
  holdings: ScalableHolding[],
  coins: Array<{ ticker?: string; position?: { filled?: number | string } }>,
): Record<string, number> {
  const snapshot: Record<string, number> = {};
  for (const h of holdings) {
    if (h.quantity) snapshot[h.isin] = round6(h.quantity);
  }
  for (const coin of coins) {
    const quantity = Number(coin.position?.filled || 0);
    if (coin.ticker && quantity) snapshot[`crypto:${coin.ticker.toUpperCase()}`] = round6(quantity);
  }
  return snapshot;
}

export function sameSnapshot(previous: unknown, current: Record<string, number>): boolean {
  if (!previous || typeof previous !== "object") return false;
  const before = previous as Record<string, number>;
  return Array.from(new Set([...Object.keys(before), ...Object.keys(current)]))
    .every((key) => Math.abs(Number(before[key] || 0) - (current[key] || 0)) <= QUANTITY_TOLERANCE);
}
