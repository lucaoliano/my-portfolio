import { Firestore } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { readScalableConfig } from "../scalableVault.js";
import { RESOLVE_BROKER_IDS_QUERY, ScalableGraphQLResponseData } from "../scalableQueries.js";
import {
  RETIREMENT_OVERVIEW_QUERY,
  RETIREMENT_PRODUCTS_QUERY,
  RetirementAccountSummary,
  WEALTH_OVERVIEW_QUERY,
  WEALTH_PORTFOLIOS_QUERY,
  WealthPortfolioSummary,
  parseRetirementOverview,
  parseRetirementProducts,
  parseWealthOverview,
  parseWealthPortfolios,
} from "../scalableInsights.js";
import { isDemoToken } from "./config.js";
import { ScalableKeyPair, ScalableSessionContext } from "./types.js";
import {
  extractPersonIdFromToken,
  extractSessionIdFromToken,
  isTokenExpiredOrExpiringSoon,
} from "./tokens.js";
import { refreshScalableToken, executeScalableGraphQL } from "./client.js";

/**
 * Tiene solo i portafogli personali, come scalable-cli: una configurazione assente o sconosciuta
 * (es. conto cointestato) non va mai trattata come personale.
 */
export function personalIds(items: Array<{ id?: string; configuration?: string }> | undefined): string[] {
  const ids = (items || [])
    .filter((item) => item.configuration === "SINGLE")
    .map((item) => (item.id || "").trim())
    .filter(Boolean);
  return Array.from(new Set(ids));
}

/**
 * Resolves broker accountId, selected portfolioId, and all accessible portfolioIds.
 */
export async function resolveScalableIds(
  keyPair: ScalableKeyPair,
  accessToken: string,
  refreshToken?: string,
  userId?: string,
  db?: FirebaseFirestore.Firestore,
  idToken?: string,
  sessionId?: string,
  preferredPortfolioId?: string,
): Promise<{
  accountId: string;
  portfolioId: string;
  availablePortfolioIds: string[];
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  sessionId?: string;
}> {
  let currentToken = accessToken;
  let currentRefresh = refreshToken;
  let currentIdToken = idToken;
  let currentSessionId: string | undefined = sessionId || extractSessionIdFromToken(currentToken, currentIdToken) || undefined;

  if (currentRefresh && userId && db && isTokenExpiredOrExpiringSoon(currentToken, 300)) {
    try {
      console.log("[resolveScalableIds] Token expired or expiring soon, proactively refreshing...");
      const refreshed = await refreshScalableToken(
        currentRefresh,
        keyPair,
        userId,
        db,
        currentToken,
        currentIdToken,
        currentSessionId,
      );
      currentToken = refreshed.accessToken;
      if (refreshed.refreshToken) currentRefresh = refreshed.refreshToken;
      if (refreshed.idToken) currentIdToken = refreshed.idToken;
      if (refreshed.sessionId) currentSessionId = refreshed.sessionId;
    } catch (e) {
      console.warn("[resolveScalableIds] Initial proactive token refresh warning:", e);
    }
  }

  const personId = extractPersonIdFromToken(currentToken, currentIdToken);
  if (!personId) {
    throw new Error("Impossibile estrarre l'identificativo account dal token Scalable.");
  }

  const result = await executeScalableGraphQL(
    RESOLVE_BROKER_IDS_QUERY,
    { id: personId },
    "ResolveBrokerIds",
    keyPair,
    currentToken,
    currentRefresh,
    userId,
    db,
    currentIdToken,
    currentSessionId,
  );

  currentToken = result.currentAccessToken;
  currentRefresh = result.currentRefreshToken;
  currentIdToken = result.currentIdToken;
  currentSessionId = result.currentSessionId;

  const accountId = result.data?.account?.id || personId;
  const availablePortfolioIds = personalIds(result.data?.account?.brokerPortfolios);
  if (availablePortfolioIds.length === 0) {
    throw new HttpsError("failed-precondition", "Nessun portafoglio personale Scalable disponibile per questo conto.");
  }
  const chosenPortfolioId =
    (preferredPortfolioId && availablePortfolioIds.includes(preferredPortfolioId) ? preferredPortfolioId : undefined) ||
    availablePortfolioIds[0];

  return {
    accountId,
    portfolioId: chosenPortfolioId,
    availablePortfolioIds,
    accessToken: currentToken,
    refreshToken: currentRefresh,
    idToken: currentIdToken,
    sessionId: currentSessionId,
  };
}

export async function resolveScalableSessionContext(
  userId: string,
  db: Firestore,
): Promise<ScalableSessionContext | null> {
  const configSnap = await readScalableConfig(db, userId);
  if (!configSnap.exists) return null;
  const config = configSnap.data();
  const apiToken = config?.apiToken as string | undefined;
  if (
    !config?.enabled ||
    config.status !== "connected" ||
    !apiToken ||
    isDemoToken(apiToken) ||
    !config.dpopPrivateKey ||
    !config.dpopPublicKeyJwk
  ) {
    return null;
  }

  const keyPair: ScalableKeyPair = {
    privateKey: config.dpopPrivateKey as string,
    publicJwk: config.dpopPublicKeyJwk as { kty: string; crv: string; x: string; y: string },
  };
  const resolved = await resolveScalableIds(
    keyPair,
    apiToken,
    config.refreshToken as string | undefined,
    userId,
    db,
    config.idToken as string | undefined,
    config.sessionId as string | undefined,
    config.selectedPortfolioId as string | undefined,
  );
  return { keyPair, ...resolved };
}

/** Esegue una query e riporta nella sessione i token eventualmente rinnovati. */
export async function runInSession(
  session: ScalableSessionContext,
  query: string,
  variables: Record<string, unknown>,
  operationName: string,
  userId?: string,
  db?: Firestore,
): Promise<ScalableGraphQLResponseData | undefined> {
  const res = await executeScalableGraphQL(
    query,
    variables,
    operationName,
    session.keyPair,
    session.accessToken,
    session.refreshToken,
    userId,
    db,
    session.idToken,
    session.sessionId,
  );
  session.accessToken = res.currentAccessToken;
  if (res.currentRefreshToken) session.refreshToken = res.currentRefreshToken;
  if (res.currentIdToken) session.idToken = res.currentIdToken;
  if (res.currentSessionId) session.sessionId = res.currentSessionId;
  return res.data;
}

export async function fetchWealthPortfolios(
  session: ScalableSessionContext,
  userId?: string,
  db?: Firestore,
): Promise<WealthPortfolioSummary[]> {
  const data = await runInSession(
    session, WEALTH_PORTFOLIOS_QUERY, { accountId: session.accountId }, "WealthPortfolios", userId, db,
  );
  const result: WealthPortfolioSummary[] = [];
  for (const portfolio of parseWealthPortfolios(data?.account)) {
    const overview = await runInSession(
      session, WEALTH_OVERVIEW_QUERY, { portfolioId: portfolio.id }, "WealthOverview", userId, db,
    );
    result.push(parseWealthOverview(overview, portfolio));
  }
  return result;
}

export async function fetchRetirementAccounts(
  session: ScalableSessionContext,
  userId?: string,
  db?: Firestore,
): Promise<RetirementAccountSummary[]> {
  const data = await runInSession(
    session, RETIREMENT_PRODUCTS_QUERY, { personId: session.accountId }, "RetirementProducts", userId, db,
  );
  const result: RetirementAccountSummary[] = [];
  for (const account of parseRetirementProducts(data)) {
    if (account.opening) {
      result.push(account);
      continue;
    }
    const overview = await runInSession(
      session, RETIREMENT_OVERVIEW_QUERY, { productId: account.id }, "RetirementOverview", userId, db,
    );
    result.push(parseRetirementOverview(overview, account));
  }
  return result;
}
