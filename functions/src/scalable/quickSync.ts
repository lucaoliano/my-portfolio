// Sincronizzazione rapida: liquidità e quotazioni delle posizioni. Non tocca movimenti, report fiscale,
// watchlist, piani, avvisi, gruppi né le schede dei titoli.
import { Firestore, FieldValue } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { scalablePublicConfigRef, scalableSecretsRef } from "../scalableVault.js";
import { resolveScalableIds } from "./account.js";
import { cashConfigUpdates, holdingQuoteEntry, ScalableQuoteEntry } from "./configUpdates.js";
import {
  fetchScalableLimits,
  fetchScalableOvernight,
  fetchScalableRawHoldings,
  mapScalableHoldings,
} from "./portfolioSections.js";
import { holdingsSnapshot, sameSnapshot } from "./positions.js";
import { readUserScalableQuoteSource } from "./quotes.js";
import { ScalableKeyPair, ScalableSessionContext, ScalableSyncSection, SyncPortfolioData } from "./types.js";

/** Oltre questa età dall'ultima sincronizzazione completa se ne fa un'altra. */
const FULL_SYNC_MAX_AGE_MS = 6 * 60 * 60 * 1000;
/** Con differenze o sezioni mancanti si riprova prima, ma non a ogni apertura: possono essere permanenti. */
const RETRY_FULL_SYNC_AGE_MS = 30 * 60 * 1000;

/**
 * Condizioni verificabili senza chiamare Scalable. Modalità assente o sconosciuta = completa,
 * come si aspettano le app già installate.
 */
export function canTryQuickSync(config: Record<string, unknown>, data: SyncPortfolioData | undefined): boolean {
  if (data?.mode !== "auto" || data.forceFullSync) return false;
  const age = Date.now() - Date.parse(String(config.lastFullSyncAt || ""));
  const nonEmpty = (value: unknown) => Array.isArray(value) && value.length > 0;
  const needsRetry = nonEmpty(config.positionMismatches) || nonEmpty(config.lastFullSyncIncompleteSections);
  if (!(age >= 0 && age < (needsRetry ? RETRY_FULL_SYNC_AGE_MS : FULL_SYNC_MAX_AGE_MS))) return false;
  const requested = data.portfolioId || config.selectedPortfolioId;
  return Boolean(config.syncedPortfolioId) && (!requested || requested === config.syncedPortfolioId);
}

export interface QuickSyncResult {
  success: true;
  mode: "quick";
  importedCount: 0;
  updatedCount: 0;
  deduplicatedCount: 0;
  totalTransactions: number;
  priceAlertsCount: number;
  cashBalance: number | undefined;
  taxLossesTotal: number;
  incompleteSections: ScalableSyncSection[];
  syncedAt: string;
}

/**
 * Restituisce `result` se la sincronizzazione rapida è bastata. Altrimenti (quantità o deposito cambiati)
 * non scrive nulla e restituisce la sessione, con i token eventualmente rinnovati, per quella completa.
 */
export async function runScalableQuickSync(input: {
  db: Firestore;
  userId: string;
  config: Record<string, unknown>;
  keyPair: ScalableKeyPair;
  portfolioId?: string;
}): Promise<{ result?: QuickSyncResult; session: ScalableSessionContext }> {
  const { db, userId, config, keyPair } = input;
  const resolved = await resolveScalableIds(
    keyPair,
    config.apiToken as string,
    config.refreshToken as string | undefined,
    userId,
    db,
    config.idToken as string | undefined,
    config.sessionId as string | undefined,
    input.portfolioId,
  );
  const session: ScalableSessionContext = { keyPair, ...resolved };
  if (session.portfolioId !== config.syncedPortfolioId) return { session };

  const failedSections = new Set<ScalableSyncSection>();
  const quoteSource = await readUserScalableQuoteSource(db, userId);
  const limits = await fetchScalableLimits(session, failedSections, userId, db);
  const { rawHoldings, rawCryptoCoins } = await fetchScalableRawHoldings(session, quoteSource, userId, db);
  const holdings = await mapScalableHoldings(session, rawHoldings, userId, db);
  if (!sameSnapshot(config.syncedHoldings, holdingsSnapshot(holdings, rawCryptoCoins))) return { session };
  const overnight = await fetchScalableOvernight(session, failedSections, null, userId, db);

  const nowIso = new Date().toISOString();
  const quotes: Record<string, ScalableQuoteEntry> = {};
  for (const h of holdings) {
    if (h.currentPrice > 0) quotes[h.isin] = holdingQuoteEntry(h, nowIso);
  }
  // I titoli inseriti con il ticker hanno una copia della quotazione: va aggiornata insieme all'ISIN
  const assetsSnap = await db.collection(`portfolios/${userId}/assets`).get();
  for (const asset of assetsSnap.docs) {
    const isin = asset.data().isin as string | undefined;
    if (isin && quotes[isin] && !quotes[asset.id]) quotes[asset.id] = { ...quotes[isin], symbol: asset.id };
  }

  const cash = cashConfigUpdates({
    config,
    failedSections,
    cashBalance: limits.cashBalance,
    overnight,
    buyingPower: limits.buyingPower,
    isDpop: true,
  });
  const batch = db.batch();
  if (Object.keys(quotes).length > 0) {
    batch.set(db.doc(`portfolios/${userId}/settings/scalable_quotes`), quotes, { merge: true });
  }
  // Lo scollegamento può arrivare a metà sincronizzazione: non va annullato riscrivendo "connected"
  const secretSnap = await scalableSecretsRef(db, userId).get();
  if (!secretSnap.data()?.apiToken) {
    throw new HttpsError("aborted", "Conto scollegato durante la sincronizzazione.");
  }
  batch.update(scalablePublicConfigRef(db, userId), {
    ...cash.updates,
    status: "connected",
    lastSyncedAt: nowIso,
    errorMessage: FieldValue.delete(),
  });
  await batch.commit();

  return {
    session,
    result: {
      success: true,
      mode: "quick",
      importedCount: 0,
      updatedCount: 0,
      deduplicatedCount: 0,
      totalTransactions: Number(config.syncedTransactionsCount || 0),
      priceAlertsCount: Number(config.priceAlertsCount || 0),
      cashBalance: cash.totalCashBalance,
      taxLossesTotal: Number(config.taxLossesTotal || 0),
      incompleteSections: Array.from(failedSections),
      syncedAt: nowIso,
    },
  };
}
