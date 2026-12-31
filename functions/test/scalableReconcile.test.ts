import test from "node:test";
import assert from "node:assert/strict";
import { hasChanges, namesCompatible, planScalableReconcile, ExistingTxDoc } from "../src/scalable/reconcile.js";
import { penceToPounds } from "../src/currency.js";
import { computePositionMismatches, sameSnapshot } from "../src/scalable/positions.js";
import type { ScalableHolding, ScalableTransactionPayload } from "../src/scalable/types.js";
import { transactionsOfSyncedDeposit } from "../../src/utils/scalableDeposit.js";

const APPLE = "US0378331005";
const WORLD = "IE00B4L5Y983";
const DATE = "2026-03-10T10:00:00Z";

const item = (over: Partial<ScalableTransactionPayload> = {}): ScalableTransactionPayload => ({
  id: "t1", symbol: APPLE, isin: APPLE, name: "Apple Inc.", quantity: 2, price: 100, date: DATE, type: "BUY", ...over,
});
const manual = (over: Partial<ExistingTxDoc> = {}): ExistingTxDoc => ({
  id: "m1", symbol: "AAPL", name: "Apple", quantity: 2, purchasePrice: 100, date: DATE, type: "BUY", ...over,
});
const plan = (
  items: ScalableTransactionPayload[],
  existingDocs: ExistingTxDoc[],
  over: { assets?: Map<string, Record<string, unknown>>; portfolioId?: string; removeSynthetic?: boolean; held?: number } = {},
) => planScalableReconcile({
  items, existingDocs, assets: over.assets || new Map(), portfolioId: "portfolioId" in over ? over.portfolioId : "p1",
  targetGroup: "Scalable", nativeGroups: null, removeSynthetic: over.removeSynthetic ?? true, nowIso: "now",
  heldQuantities: over.held === undefined ? undefined : new Map([[APPLE, over.held]]),
});

test("abbinamento: ticker senza ISIN si collega solo se anche il nome è compatibile", () => {
  const same = plan([item()], [manual()]);
  assert.deepEqual([same.creates.length, same.updates.map((u) => u.id)], [0, ["m1"]]);
  assert.equal(same.updates[0].data.isin, APPLE);
  assert.equal(same.updates[0].data.scalablePortfolioId, "p1");

  const other = plan([item()], [manual({ symbol: "MSFT", name: "Microsoft" })]);
  assert.deepEqual([other.creates.map((c) => c.id), other.updates.length], [["scalable_t1"], 0]);
});

test("abbinamento: un ISIN noto e diverso non combacia mai, da qualunque fonte arrivi", () => {
  // Stesso nome, giorno, quantità e prezzo: basta l'ISIN a escluderlo
  for (const [doc, assets] of [
    [manual({ isin: WORLD, name: "Apple Inc." }), new Map()],
    [manual({ symbol: WORLD, name: "Apple Inc." }), new Map()],
    [manual({ name: "Apple Inc." }), new Map([["AAPL", { isin: WORLD }]])],
    [manual({ isin: WORLD, symbol: APPLE }), new Map()],
  ] as const) {
    const res = plan([item()], [doc], { assets: assets as Map<string, Record<string, unknown>> });
    assert.deepEqual([res.creates.length, res.updates.length], [1, 0]);
  }
});

test("abbinamento: le parole generiche non bastano, i nomi identici sì", () => {
  assert.equal(namesCompatible("iShares Core MSCI World", "Xtrackers MSCI World UCITS ETF"), false);
  assert.equal(namesCompatible("Deutsche Telekom AG", "Deutsche Bank AG"), false);
  assert.equal(namesCompatible("iShares Core MSCI World", "iShares Core MSCI World"), true);
  assert.equal(namesCompatible("Nestlé SA", "Nestle"), true);
});

test("abbinamento: un movimento esatto o per titolo ha la precedenza su quello per nome", () => {
  const docs = [manual({ id: "a" }), manual({ id: "b", symbol: APPLE, isin: APPLE })];
  const res = plan([item()], docs);
  assert.deepEqual(res.updates.map((u) => u.id), ["b"]);
});

test("cambio deposito: i documenti dell'altro restano e non vengono abbinati", () => {
  const old = manual({ id: "scalable_old", symbol: APPLE, isin: APPLE, source: "scalable_mcp", scalablePortfolioId: "p0" });
  const linked = manual({ id: "m2", symbol: APPLE, isin: APPLE, source: "scalable_mcp", scalablePortfolioId: "p0" });
  const res = plan([item()], [old, linked]);
  assert.deepEqual([res.creates.map((c) => c.id), res.updates.length, res.deletes], [["scalable_t1"], 0, []]);
  assert.equal(res.creates[0].data.scalablePortfolioId, "p1");

  const all = res.resultingDocs;
  assert.equal(transactionsOfSyncedDeposit(all, "p1").length, 1);
  assert.equal(transactionsOfSyncedDeposit(all, undefined).length, 3);
  assert.equal(transactionsOfSyncedDeposit([manual()], "p1").length, 1);
});

const synthetic = (over: Partial<ExistingTxDoc> = {}) => manual({
  id: `scalable_holding_${APPLE}`, symbol: APPLE, isin: APPLE, source: "scalable_mcp", externalId: `holding_${APPLE}`, ...over,
});

test("acquisti sintetici: rimossi solo quando è sicuro", () => {
  const real = item({ quantity: 3 });
  assert.deepEqual(plan([real], [synthetic()]).deletes, [`scalable_holding_${APPLE}`]);
  assert.deepEqual(plan([real], [synthetic({ scalablePortfolioId: "p0" })]).deletes, []);
  assert.deepEqual(plan([real], [synthetic({ source: undefined })]).deletes, []);
  assert.deepEqual(plan([real], [synthetic({ id: "m9" })]).deletes, []);
  assert.deepEqual(plan([item({ isin: WORLD, symbol: WORLD })], [synthetic()]).deletes, []);
  assert.deepEqual(plan([real], [synthetic()], { removeSynthetic: false }).deletes, []);
});

test("acquisti sintetici: restano se i movimenti veri coprono solo una parte della posizione", () => {
  const ten = synthetic({ quantity: 10 });
  assert.deepEqual(plan([item({ quantity: 2 })], [ten], { held: 12 }).deletes, []);
  assert.deepEqual(plan([item({ quantity: 4, type: "SELL" })], [ten], { held: 6 }).deletes, []);
  assert.deepEqual(plan([item({ quantity: 10 })], [ten], { held: 10 }).deletes, [ten.id]);
});

test("acquisti sintetici: la quantità segue la posizione", () => {
  const holding = item({ id: `holding_${APPLE}`, quantity: 5, price: 90 });
  const res = plan([holding], [synthetic()]);
  assert.deepEqual([res.updates[0].data.quantity, res.updates[0].data.purchasePrice], [5, 90]);
  assert.equal(plan([holding], res.resultingDocs).updates.length, 0);
});

test("acquisti sintetici: non creati se ci sono già movimenti veri, né presi a un altro deposito", () => {
  const holding = item({ id: `holding_${APPLE}`, quantity: 5 });
  const real = manual({ id: "scalable_x", isin: APPLE, source: "scalable_mcp", externalId: "x" });
  assert.equal(plan([holding], [real]).creates.length, 0);

  const res = plan([holding], [synthetic({ scalablePortfolioId: "p0" })]);
  assert.deepEqual([res.creates.map((c) => c.id), res.updates.length, res.deletes], [[`scalable_holding_${APPLE}_p1`], 0, []]);
  const again = plan([holding], res.resultingDocs);
  assert.deepEqual([again.creates.length, again.updates.length], [0, 0]);
});

test("scritture: null, campo assente e stessi gruppi non sono modifiche", () => {
  assert.equal(hasChanges({ a: ["x"] }, { a: ["x"], isin: null, lastSyncedAt: "2" }), false);
  assert.equal(hasChanges({ a: ["x", "y"] }, { a: ["x"] }), true);
  assert.equal(hasChanges({}, { fee: 0 }), true);
});

const holding = (over: Partial<ScalableHolding> = {}): ScalableHolding => ({
  isin: APPLE, name: "Apple", quantity: 10, pendingQuantity: 0, currentPrice: 1, averagePrice: 1, valuation: 1,
  currency: "EUR", category: "Azioni", instrumentType: "STOCK", ...over,
});
const owned = (id: string, quantity: number, over: Partial<ExistingTxDoc> = {}) =>
  manual({ id, symbol: APPLE, isin: APPLE, quantity, source: "scalable_mcp", ...over });
const mismatches = (docs: ExistingTxDoc[], holdings: ScalableHolding[], cryptoIsins: string[] = []) =>
  computePositionMismatches({ docs, holdings, assets: new Map(), portfolioId: "p1", cryptoIsins });

test("differenze: in entrambi i versi, con frazioni, depositi e ordini in attesa", () => {
  assert.deepEqual(mismatches([owned("a", 12)], [holding()]),
    [{ isin: APPLE, name: "Apple", appQuantity: 12, scalableQuantity: 10 }]);
  assert.deepEqual(mismatches([], [holding()]).map((m) => m.appQuantity), [0]);
  assert.deepEqual(mismatches([owned("a", 2)], []).map((m) => m.scalableQuantity), [0]);
  assert.deepEqual(mismatches([owned("a", 0.1), owned("b", 0.2)], [holding({ quantity: 0.3 })]), []);
  assert.deepEqual(mismatches([owned("a", 10), owned("b", 4, { scalablePortfolioId: "p0" })], [holding()]), []);
  assert.deepEqual(mismatches([owned("a", 10), owned("b", 4, { source: undefined })], [holding()]), []);
  assert.deepEqual(mismatches([owned("a", 12)], [holding({ pendingQuantity: 2 })]), []);
  assert.deepEqual(mismatches([owned("a", 8)], [holding({ pendingQuantity: 2 })]), []);
});

test("differenze: criptovalute escluse (ETP, tipo strumento e monete vendute)", () => {
  assert.deepEqual(mismatches([owned("a", 3)], [holding()], [APPLE]), []);
  assert.deepEqual(mismatches([owned("a", 3)], [holding({ instrumentType: "CRYPTO_ETP" })]), []);
  assert.deepEqual(mismatches([owned("a", 3, { externalId: "crypto_1" })], []), []);
});

test("riferimento posizioni: assente o diverso richiede la sincronizzazione completa", () => {
  assert.equal(sameSnapshot(undefined, {}), false);
  assert.equal(sameSnapshot({ A: 1 }, { A: 1.00001 }), true);
  assert.equal(sameSnapshot({ A: 1 }, {}), false);
  assert.equal(sameSnapshot({ A: 1 }, { A: 1, B: 2 }), false);
});

test("titolo in due portafogli: il movimento a mano di un familiare non viene preso per quello Scalable", () => {
  const same = { symbol: APPLE, isin: APPLE, name: "Apple Inc." };
  const hers = manual({ id: "hers", ...same, portfolioId: "maria" });
  const only = plan([item()], [hers]);
  assert.deepEqual([only.creates.map((c) => c.id), only.updates.length, only.deletes], [["scalable_t1"], 0, []]);

  // Il proprio, inserito a mano nel portafoglio principale, si abbina ancora
  for (const portfolioId of [undefined, "default"]) {
    const both = plan([item()], [hers, manual({ id: "mine", ...same, portfolioId })]);
    assert.deepEqual([both.creates.length, both.updates.map((u) => u.id)], [0, ["mine"]]);
  }
  // Un movimento Scalable spostato in un altro portafoglio resta riconosciuto e non si duplica
  const moved = plan([item()], [manual({ id: "scalable_t1", ...same, source: "scalable_mcp", externalId: "t1", portfolioId: "maria" })]);
  assert.equal(moved.creates.length, 0);
});

test("quotazioni in pence convertite in sterline, le altre invariate", () => {
  assert.deepEqual(
    penceToPounds({ currency: "GBp", regularMarketPrice: 95, regularMarketChange: 2, regularMarketChangePercent: 2.1 }),
    { currency: "GBP", regularMarketPrice: 0.95, regularMarketChange: 0.02, regularMarketChangePercent: 2.1 },
  );
  const usd = { currency: "USD", regularMarketPrice: 95 };
  assert.equal(penceToPounds(usd), usd);
});
