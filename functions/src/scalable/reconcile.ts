// Abbinamento dei movimenti Scalable con i documenti già in Firestore: funzioni pure, nessuna scrittura
import { SCALABLE_ISIN_PATTERN } from "./config.js";
import { ScalableTransactionPayload } from "./types.js";

export interface ExistingTxDoc {
  id: string;
  symbol?: string;
  name?: string;
  quantity?: number;
  purchasePrice?: number;
  date?: string;
  type?: string;
  groups?: string[];
  group?: string;
  source?: string;
  externalId?: string;
  isin?: string | null;
  currency?: string;
  fee?: number;
  taxes?: number;
  detailsSynced?: boolean;
  /** Deposito Scalable da cui arriva il movimento */
  scalablePortfolioId?: string;
  /** Portafoglio dell'app; assente = quello principale, dove arrivano i movimenti Scalable */
  portfolioId?: string;
}

export interface ReconcileInput {
  items: ScalableTransactionPayload[];
  existingDocs: ExistingTxDoc[];
  /** Documenti di `assets`, per risalire all'ISIN di un movimento inserito con il ticker */
  assets: Map<string, Record<string, unknown>>;
  /** Deposito sincronizzato; assente nei flussi che non lo conoscono (demo, MCP legacy) */
  portfolioId?: string;
  targetGroup: string;
  /** Gruppi nativi Scalable per ISIN; null = non sincronizzarli */
  nativeGroups: Map<string, string[]> | null;
  /** true = i movimenti sono stati letti senza errori: si possono togliere gli acquisti sintetici superati */
  removeSynthetic: boolean;
  /** Quantità possedute per ISIN secondo Scalable: decidono se un acquisto sintetico è davvero superato */
  heldQuantities?: Map<string, number>;
  nowIso: string;
}

export interface ReconcilePlan {
  creates: Array<{ id: string; data: Record<string, unknown> }>;
  updates: Array<{ id: string; data: Record<string, unknown> }>;
  deletes: string[];
  /** Documenti come saranno dopo aver applicato il piano, ordinati per id */
  resultingDocs: ExistingTxDoc[];
  deduplicatedCount: number;
}

const SYNTHETIC_DOC_PREFIX = "scalable_holding_";
const SYNTHETIC_ITEM_PREFIX = "holding_";

const upper = (value: unknown): string => typeof value === "string" ? value.trim().toUpperCase() : "";
const isinOrEmpty = (value: unknown): string => SCALABLE_ISIN_PATTERN.test(upper(value)) ? upper(value) : "";

/** ISIN noto di un documento: campo `isin`, simbolo che è un ISIN, oppure assets/{symbol}.isin. */
export function knownDocIsin(
  doc: { symbol?: string; isin?: string | null },
  assets: Map<string, Record<string, unknown>>,
): string {
  return upper(doc.isin) || isinOrEmpty(doc.symbol) || upper(doc.symbol ? assets.get(doc.symbol)?.isin : "");
}

// Parole che non identificano un titolo: forme societarie, emittenti di ETF, indici e classi di quota
const GENERIC_NAME_WORDS = new Set((
  "inc corp corporation co company ltd limited plc spa ag sa se nv ab asa oyj kgaa holding holdings group the of and de " +
  "class shares share stock reg registered adr ads ord common preferred pref " +
  "ishares xtrackers vanguard amundi lyxor invesco spdr wisdomtree vaneck hsbc ubs franklin fidelity jpmorgan " +
  "etf etc etn ucits fund index core msci ftse stoxx solactive bloomberg nasdaq dow jones acc accumulating dist distributing " +
  "usd eur gbp chf hedged world all global emerging developed markets market europe european euro usa us america american " +
  "japan china pacific small mid large cap value growth dividend quality momentum esg sri screened select enhanced active " +
  "bond bonds govt government corporate treasury yield high short long term year physical gold silver commodity " +
  "information technology health care healthcare energy financials industrials consumer " +
  "international general united first new national bank banco deutsche royal"
).split(" "));

const nameWords = (name: unknown): string[] => String(name || "")
  .normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "")
  .toLowerCase()
  .split(/[^a-z0-9]+/)
  .filter(Boolean);

/**
 * Nomi uguali, oppure con almeno una parola distintiva in comune. Nel dubbio si dice di no: un abbinamento
 * mancato crea un doppione visibile, uno sbagliato altera in silenzio un titolo diverso.
 */
export function namesCompatible(a: unknown, b: unknown): boolean {
  const wa = nameWords(a);
  const wb = nameWords(b);
  if (wa.length === 0 || wb.length === 0) return false;
  if (wa.join(" ") === wb.join(" ")) return true;
  const distinctive = new Set(wa.filter((w) => w.length > 1 && !/^\d+$/.test(w) && !GENERIC_NAME_WORDS.has(w)));
  return wb.some((w) => distinctive.has(w));
}

/** true se il documento non appartiene a un altro deposito. */
const sameDeposit = (doc: ExistingTxDoc, portfolioId?: string): boolean =>
  !portfolioId || !doc.scalablePortfolioId || doc.scalablePortfolioId === portfolioId;

/**
 * Movimento inserito a mano in un altro portafoglio dell'app (es. quello di un familiare con un suo broker):
 * può avere stesso titolo, quantità e giorno di uno Scalable, ma non è lo stesso acquisto.
 */
const belongsToOtherPortfolio = (doc: ExistingTxDoc): boolean =>
  doc.source !== "scalable_mcp" && Boolean(doc.portfolioId) && doc.portfolioId !== "default";

const isSyntheticDoc = (doc: ExistingTxDoc): boolean =>
  doc.id.startsWith(SYNTHETIC_DOC_PREFIX) || Boolean(doc.externalId?.startsWith(SYNTHETIC_ITEM_PREFIX));

/**
 * "strong" = stesso ISIN o simbolo; "weak" = ISIN del documento sconosciuto, ma stesso giorno, prezzo vicino
 * e nome compatibile. null = non è lo stesso movimento.
 */
function fuzzyMatch(
  doc: ExistingTxDoc,
  item: ScalableTransactionPayload,
  assets: Map<string, Record<string, unknown>>,
): "strong" | "weak" | null {
  if ((doc.type || "BUY").toUpperCase() !== item.type) return null;
  if (Math.abs(Number(doc.quantity || 0) - item.quantity) > 0.0001) return null;

  const itemDay = item.date ? item.date.slice(0, 10) : "";
  const docDay = doc.date ? doc.date.slice(0, 10) : "";
  const itemTime = item.date ? new Date(item.date).getTime() : 0;
  const docTime = doc.date ? new Date(doc.date).getTime() : 0;
  const isSameDay = docDay === itemDay;
  if (!isSameDay && !(Math.abs(docTime - itemTime) / (1000 * 60 * 60 * 24) <= 3)) return null;

  const docPrice = Number(doc.purchasePrice || 0);
  const priceDiff = Math.abs(docPrice - item.price);
  const isPriceClose = priceDiff < 0.05 || (docPrice > 0 && priceDiff / docPrice < 0.02);

  const docIsin = knownDocIsin(doc, assets);
  const itemIsin = upper(item.isin) || isinOrEmpty(item.symbol);
  if (docIsin && itemIsin && docIsin !== itemIsin) return null;

  const docSymbol = upper(doc.symbol);
  if ((docIsin && docIsin === itemIsin) || (docSymbol && docSymbol === upper(item.symbol))) {
    return isPriceClose || isSameDay ? "strong" : null;
  }
  return !docIsin && isSameDay && isPriceClose && namesCompatible(doc.name, item.name) ? "weak" : null;
}

export function planScalableReconcile(input: ReconcileInput): ReconcilePlan {
  const { existingDocs, assets, portfolioId, targetGroup, nativeGroups, nowIso } = input;
  const validItems = input.items.filter((item) => item.quantity > 0 && item.price > 0);
  const isSyntheticItem = (item: ScalableTransactionPayload) => item.id.startsWith(SYNTHETIC_ITEM_PREFIX);

  // Un acquisto sintetico non si crea se il deposito ha già movimenti veri di quel titolo
  const realDocIsins = new Set(
    existingDocs
      .filter((d) => d.source === "scalable_mcp" && !isSyntheticDoc(d) && sameDeposit(d, portfolioId))
      .map((d) => knownDocIsin(d, assets)),
  );
  const items = validItems.filter((item) => !isSyntheticItem(item) || !realDocIsins.has(upper(item.isin)));

  // Prima tutti gli abbinamenti esatti, poi quelli per titolo, infine quelli per nome: così un abbinamento
  // debole non porta via il documento che spetta a un altro movimento
  const matches = new Map<ScalableTransactionPayload, ExistingTxDoc>();
  const matchedIds = new Set<string>();
  const assign = (item: ScalableTransactionPayload, doc: ExistingTxDoc | undefined) => {
    if (!doc) return;
    matches.set(item, doc);
    matchedIds.add(doc.id);
  };
  for (const item of items) {
    assign(item, existingDocs.find((d) =>
      !matchedIds.has(d.id) &&
      (d.externalId === item.id || d.id === `scalable_${item.id}`) &&
      // L'id sintetico si ripete tra depositi: non va preso quello di un altro
      (!isSyntheticItem(item) || sameDeposit(d, portfolioId)),
    ));
  }
  for (const strength of ["strong", "weak"] as const) {
    for (const item of items) {
      if (matches.has(item)) continue;
      assign(item, existingDocs.find((d) =>
        !matchedIds.has(d.id) &&
        !(d.id.startsWith("scalable_") && d.id !== `scalable_${item.id}`) &&
        sameDeposit(d, portfolioId) &&
        !belongsToOtherPortfolio(d) &&
        fuzzyMatch(d, item, assets) === strength,
      ));
    }
  }

  const resulting = new Map<string, ExistingTxDoc>(existingDocs.map((d) => [d.id, d]));
  const creates: ReconcilePlan["creates"] = [];
  const updates: ReconcilePlan["updates"] = [];
  const deletes: string[] = [];
  let deduplicatedCount = 0;
  const depositTag = portfolioId ? { scalablePortfolioId: portfolioId } : {};

  for (const item of items) {
    const deterministicId = `scalable_${item.id}`;
    const nativeGrps = (item.isin && nativeGroups?.get(item.isin.toUpperCase())) || [];
    const matched = matches.get(item);

    if (matched) {
      const duplicate = resulting.get(deterministicId);
      if (matched.id !== deterministicId && duplicate && !matchedIds.has(deterministicId) && sameDeposit(duplicate, portfolioId)) {
        deletes.push(deterministicId);
        resulting.delete(deterministicId);
        matchedIds.add(deterministicId);
        deduplicatedCount++;
      }

      const data: Record<string, unknown> = {
        externalId: item.id,
        source: "scalable_mcp",
        currency: item.currency || "EUR",
        isin: item.isin || matched.isin || null,
        purchasePrice: item.fee !== undefined ? item.price : (matched.purchasePrice ? matched.purchasePrice : item.price),
        ...(nativeGrps.length > 0 ?
          { groups: Array.from(new Set([...(matched.groups || (matched.group ? [matched.group] : [targetGroup])), ...nativeGrps])) } :
          {}),
        ...(item.fee !== undefined ? { fee: item.fee, detailsSynced: true } : {}),
        ...(item.taxes !== undefined ? { taxes: item.taxes } : {}),
        // L'acquisto sintetico rappresenta la posizione: ne segue la quantità
        ...(isSyntheticItem(item) && matched.id.startsWith(SYNTHETIC_DOC_PREFIX) && matched.quantity !== item.quantity ?
          { quantity: item.quantity, purchasePrice: item.price } :
          {}),
        ...depositTag,
      };
      if (hasChanges(matched as unknown as Record<string, unknown>, data)) {
        updates.push({ id: matched.id, data: { ...data, lastSyncedAt: nowIso } });
        resulting.set(matched.id, { ...matched, ...data });
      }
      continue;
    }

    // Lo stesso id sintetico può essere già usato da un altro deposito
    const taken = resulting.get(deterministicId);
    const id = taken && !sameDeposit(taken, portfolioId) ? `${deterministicId}_${portfolioId}` : deterministicId;
    const data: Record<string, unknown> = {
      symbol: item.symbol,
      name: item.name,
      quantity: item.quantity,
      purchasePrice: item.price,
      currency: item.currency || "EUR",
      date: item.date,
      type: item.type,
      groups: Array.from(new Set([targetGroup, ...nativeGrps])),
      source: "scalable_mcp",
      externalId: item.id,
      isin: item.isin || null,
      ...(item.fee !== undefined ? { fee: item.fee, detailsSynced: true } : {}),
      ...(item.taxes !== undefined ? { taxes: item.taxes } : {}),
      ...depositTag,
      createdAt: nowIso,
      lastSyncedAt: nowIso,
    };
    creates.push({ id, data });
    resulting.set(id, { id, ...data } as ExistingTxDoc);
  }

  // Arrivati i movimenti veri, l'acquisto sintetico dello stesso titolo raddoppierebbe la quantità
  if (input.removeSynthetic) {
    const realItemIsins = new Set(
      validItems.filter((item) => !isSyntheticItem(item)).map((item) => upper(item.isin)).filter(Boolean),
    );
    for (const d of existingDocs) {
      if (!d.id.startsWith(SYNTHETIC_DOC_PREFIX) || d.source !== "scalable_mcp") continue;
      if (matchedIds.has(d.id) || !sameDeposit(d, portfolioId)) continue;
      const isin = knownDocIsin(d, assets);
      if (!realItemIsins.has(isin)) continue;
      // Titoli trasferiti da un altro broker: i movimenti veri coprono solo una parte della posizione
      if (input.heldQuantities) {
        const held = input.heldQuantities.get(isin) || 0;
        const real = Array.from(resulting.values())
          .filter((r) => r.source === "scalable_mcp" && !isSyntheticDoc(r) && sameDeposit(r, portfolioId) && knownDocIsin(r, assets) === isin)
          .reduce((sum, r) => sum + ((r.type || "BUY").toUpperCase() === "SELL" ? -1 : 1) * Number(r.quantity || 0), 0);
        if (Math.abs(real + Number(d.quantity || 0) - held) < Math.abs(real - held)) continue;
      }
      deletes.push(d.id);
      resulting.delete(d.id);
    }
  }

  const resultingDocs = Array.from(resulting.values()).sort((a, b) => a.id < b.id ? -1 : 1);
  return { creates, updates, deletes, resultingDocs, deduplicatedCount };
}

/** Uguaglianza di valori Firestore semplici; un campo assente vale come null. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || a === null) return b === undefined || b === null;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  if (typeof a === "object" && typeof b === "object" && b !== null) {
    const x = a as Record<string, unknown>;
    const y = b as Record<string, unknown>;
    return Array.from(new Set([...Object.keys(x), ...Object.keys(y)])).every((k) => sameValue(x[k], y[k]));
  }
  return false;
}

/** true se scrivere `next` per unione cambierebbe qualcosa; la sola data di sincronizzazione non conta. */
export function hasChanges(current: Record<string, unknown> | undefined, next: Record<string, unknown>): boolean {
  if (!current) return true;
  return Object.entries(next).some(([key, value]) => key !== "lastSyncedAt" && !sameValue(current[key], value));
}
