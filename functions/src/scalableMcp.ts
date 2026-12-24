import { getFirestore, FieldValue, Firestore, WriteBatch } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { onCall, HttpsError, CallableRequest } from "firebase-functions/v2/https";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import * as crypto from "crypto";
import { assertAuthorizedRequest, enforceRateLimit } from "./authGuard.js";
import {
  PENDING_AUTH_SECRET_KEYS,
  SCALABLE_SECRET_KEYS,
  decryptSecretFields,
  encryptSecretFields,
  readScalableConfig,
  scalablePendingAuthRef,
  scalablePublicConfigRef,
  scalableSecretsRef,
  splitScalableConfig,
  writeScalableConfig,
} from "./scalableVault.js";
import {
  BROKER_CANDLESTICKS_QUERY,
  BROKER_CHART_QUERY,
  BROKER_CRYPTO_PRICE_ALERTS_QUERY,
  BROKER_HOLDINGS_QUERY,
  BROKER_LIMITS_QUERY,
  BROKER_PORTFOLIO_CHART_QUERY,
  BROKER_PORTFOLIO_GROUPS_QUERY,
  BROKER_PRICE_ALERTS_QUERY,
  BROKER_QUOTE_QUERY,
  BROKER_SAVINGS_PLANS_QUERY,
  BROKER_SAVINGS_PLAN_EX_ANTE_COSTS_QUERY,
  BROKER_SECURITY_NEWS_QUERY,
  BROKER_SECURITY_SEARCH_QUERY,
  BROKER_TRANSACTION_DETAILS_QUERY,
  BROKER_TRANSACTIONS_QUERY,
  BROKER_WATCHLIST_QUERY,
  DISCOVER_OVERNIGHT_ACCOUNTS_QUERY,
  FIXED_TERM_DETAILS_QUERY,
  FIXED_TERM_LIST_QUERY,
  IS_2FA_ON_LOGIN_ENABLED_QUERY,
  OVERNIGHT_SUMMARY_QUERY,
  OVERNIGHT_TRANSACTIONS_QUERY,
  QuotePerformanceEntry,
  REVOKE_AUTH_ACCESS_TOKEN_MUTATION,
  RESOLVE_BROKER_IDS_QUERY,
  START_2FA_ON_LOGIN_MUTATION,
  ScalableGraphQLResponseData,
  VALIDATE_2FA_ON_LOGIN_MUTATION,
} from "./scalableQueries.js";
import {
  BATCH_QUOTES_QUERY,
  BatchQuoteInstrument,
  MAX_BATCH_QUOTE_ISINS,
  PERFORMANCE_MATRIX_QUERY,
  RETIREMENT_OVERVIEW_QUERY,
  RETIREMENT_PRODUCTS_QUERY,
  RetirementAccountSummary,
  WEALTH_OVERVIEW_QUERY,
  WEALTH_PORTFOLIOS_QUERY,
  WealthPortfolioSummary,
  parsePerformanceMatrix,
  parseRetirementOverview,
  parseRetirementProducts,
  parseWealthOverview,
  parseWealthPortfolios,
  yearToDatePercent,
} from "./scalableInsights.js";

const DEFAULT_SCALABLE_MCP_URL = "https://mcp.scalable.capital/mcp";
const ALLOWED_MCP_HOSTS = new Set(["mcp.scalable.capital"]);
// Ordini annullati/rifiutati non devono diventare acquisti nel portafoglio
const NON_EXECUTED_TX_STATUS = /CANCEL|REJECT|EXPIRE|FAIL/i;

const SCALABLE_GRAPHQL_ENDPOINT = "https://de.scalable.capital/api/cli/graphql";
const SCALABLE_CLIENT_ID = "yBM3BrpRgwSTJZRdJllvtD6jJEmyxWfE";
const SCALABLE_ISSUER = "https://secure.scalable.capital";
const SCALABLE_AUDIENCE = "https://de.scalable.capital/api-gateway";
const SCALABLE_TOKEN_ENDPOINT = `${SCALABLE_ISSUER}/oauth/token`;
// Revoca del token (RFC 7009).
const SCALABLE_REVOKE_ENDPOINT = `${SCALABLE_ISSUER}/oauth/revoke`;
/** Versione di scalable-cli a cui sono allineati query, OAuth e regole di selezione dei conti. */
const SCALABLE_USER_AGENT = "scalable-cli/1.5.1";

const MAX_TX_PAGES = 30;
const MAX_TX_DETAILS_PER_SYNC = 25;
const BATCH_OP_LIMIT = 400;

interface TestConnectionData {
  serverUrl?: string;
  apiToken: string;
}

interface SyncPortfolioData {
  targetGroup?: string;
  forceFullSync?: boolean;
  portfolioId?: string;
}

interface ForceRefreshData {
  forceRefresh?: boolean;
  portfolioId?: string;
}

interface ScalableTransactionPayload {
  id: string;
  symbol: string;
  name: string;
  quantity: number;
  price: number;
  date: string; // ISO date
  type: "BUY" | "SELL";
  currency?: string;
  fee?: number;
  taxes?: number;
  isin?: string;
  category?: string;
  needsDetailsLookup?: boolean;
}

export interface ScalableCashEventPayload {
  id: string;
  type: string;
  amount: number;
  currency: string;
  date: string;
  description?: string;
  relatedIsin?: string;
}

// ==========================================
// Classe di attivo (Azioni, Obbligazioni, Materie prime…) proposta da Scalable
// ==========================================

/** Valori scritti dalle sync precedenti come "categoria": tipi di strumento, non classi di attivo */
const LEGACY_SYNC_CATEGORIES = new Set(["ETF", "Cripto", "Azioni"]);

/**
 * Deduce la classe di attivo dal tipo di strumento Scalable e dal nome.
 * Un ETF può essere azionario, obbligazionario o monetario: il tipo da solo non basta.
 * null = non si capisce: meglio lasciare il campo vuoto che indovinare.
 */
export function deriveAssetClass(type: unknown, name: unknown): string | null {
  const t = String(type || "").toUpperCase();
  const n = String(name || "").toUpperCase();
  if (t.includes("CRYPTO")) return "Criptovalute";
  if (t.includes("BOND")) return "Obbligazioni";
  if (/MONEY MARKET|OVERNIGHT|€STR|\bESTR\b|ULTRA ?SHORT|\bCASH\b|MONETAR/.test(n)) return "Liquidità";
  if (t.includes("ETC") || t.includes("COMMODIT") ||
    /\bGOLD\b|\bSILVER\b|\bPLATINUM\b|PHYSICAL|COMMODIT|PRECIOUS|\bORO\b/.test(n)) {
    return "Materie prime";
  }
  if (/\bBONDS?\b|TREASURY|\bGOVT\b|GOVERNMENT|AGGREGATE|CORPORATE|\bCORP\b|INFLATION|OBBLIGAZ/.test(n)) {
    return "Obbligazioni";
  }
  if (t.includes("ETF") || t.includes("FUND") || t.includes("STOCK") || t.includes("EQUITY") || t.includes("SHARE")) {
    return "Azioni";
  }
  return null;
}

/**
 * La proposta di Scalable riempie solo un campo vuoto (o una sua proposta precedente):
 * una scelta fatta dall'utente non viene mai sovrascritta.
 */
function scalableCategoryUpdate(
  existing: FirebaseFirestore.DocumentData | undefined,
  derived: string | null,
): { category: string; categorySource: "scalable" } | Record<string, never> {
  if (!derived) return {};
  const current = existing?.category as string | undefined;
  const source = existing?.categorySource as string | undefined;
  if (source === "user") return {};
  const replaceable = !current ||
    source === "scalable" ||
    (!source && LEGACY_SYNC_CATEGORIES.has(current));
  if (!replaceable || (current === derived && source === "scalable")) return {};
  return { category: derived, categorySource: "scalable" };
}

interface ScalableKeyPair {
  privateKey: string;
  publicJwk: { kty: string; crv: string; x: string; y: string };
}

interface ScalableRefreshError extends Error {
  isInvalidGrant?: boolean;
  oauthError?: string;
}

const isEmulatorEnv = (): boolean => process.env.FUNCTIONS_EMULATOR === "true";

const isDemoToken = (token: string): boolean =>
  token.toLowerCase().startsWith("demo") || token.toLowerCase().startsWith("mock");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const isLegacyMcpEnabled = (): boolean => isEmulatorEnv() || process.env.ENABLE_LEGACY_MCP === "true";

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 20000,
): Promise<Response> {
  // Mai seguire redirect: un 307/308 inoltrerebbe token e corpo della richiesta a un altro indirizzo
  const res = await fetch(url, {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
    throw new Error(`Scalable HTTP ${res.status}: redirect rifiutato per sicurezza.`);
  }
  return res;
}

function sanitizeErrorForClient(err: unknown, fallback: string): string {
  if (err instanceof HttpsError) return err.message;
  const raw = err instanceof Error ? err.message : String(err || "");
  if (/rinnovo sessione|scadut|revocat|obbligatori|non configurat|mancante|non attiva|non autorizzat/i.test(raw)) {
    return raw.slice(0, 180);
  }
  return fallback;
}

/**
 * Helper per commit Firestore in blocchi sotto al limite di 500 operazioni per batch.
 */
class ChunkedBatchWriter {
  private batch: WriteBatch;
  private ops = 0;

  constructor(private readonly db: Firestore) {
    this.batch = db.batch();
  }

  private async flushIfFull() {
    if (this.ops >= BATCH_OP_LIMIT) {
      await this.batch.commit();
      this.batch = this.db.batch();
      this.ops = 0;
    }
  }

  async set(
    ref: FirebaseFirestore.DocumentReference,
    data: FirebaseFirestore.WithFieldValue<FirebaseFirestore.DocumentData>,
    options?: FirebaseFirestore.SetOptions,
  ) {
    if (options) this.batch.set(ref, data, options);
    else this.batch.set(ref, data);
    this.ops++;
    await this.flushIfFull();
  }

  async update(
    ref: FirebaseFirestore.DocumentReference,
    data: FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData>,
  ) {
    this.batch.update(ref, data);
    this.ops++;
    await this.flushIfFull();
  }

  async delete(ref: FirebaseFirestore.DocumentReference) {
    this.batch.delete(ref);
    this.ops++;
    await this.flushIfFull();
  }

  async commit() {
    if (this.ops > 0) {
      await this.batch.commit();
      this.batch = this.db.batch();
      this.ops = 0;
    }
  }
}

/**
 * Generates an RFC 9449 compliant DPoP proof for Scalable Capital requests.
 */
export function createDpopProof(
  method: string,
  url: string,
  keyPair: ScalableKeyPair,
  nonce?: string,
  accessToken?: string,
): string {
  const header = {
    typ: "dpop+jwt",
    alg: "ES256",
    jwk: keyPair.publicJwk,
  };
  const payload: Record<string, unknown> = {
    htm: method.toUpperCase(),
    htu: url.split("?")[0].split("#")[0],
    iat: Math.floor(Date.now() / 1000),
    jti: crypto.randomBytes(16).toString("hex"),
  };
  if (nonce) {
    payload.nonce = nonce;
  }
  if (accessToken) {
    payload.ath = crypto.createHash("sha256").update(accessToken).digest("base64url");
  }

  const b64Header = Buffer.from(JSON.stringify(header)).toString("base64url");
  const b64Payload = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signingInput = `${b64Header}.${b64Payload}`;

  const signer = crypto.createSign("SHA256");
  signer.update(signingInput);
  const signature = signer.sign(
    {
      key: keyPair.privateKey,
      dsaEncoding: "ieee-p1363",
    },
    "base64url",
  );

  return `${signingInput}.${signature}`;
}

interface ScalableOAuthResult {
  ok: boolean;
  status: number;
  data: Record<string, unknown> & { error?: string; error_description?: string };
}

/**
 * POST verso gli endpoint OAuth di Scalable con prova DPoP. Come in scalable-cli ripete la richiesta
 * una sola volta e solo se il server chiede davvero un nonce: un 400 qualsiasi che riporta anche
 * l'header DPoP-Nonce (es. authorization_pending, invalid_grant) non va rigiocato.
 */
async function postScalableOAuthForm(
  url: string,
  form: Record<string, string>,
  keyPair?: ScalableKeyPair,
  timeoutMs = 15_000,
): Promise<ScalableOAuthResult> {
  const body = new URLSearchParams(form).toString();
  let nonce: string | undefined;
  for (let attempt = 0; ; attempt++) {
    const headers: Record<string, string> = {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": SCALABLE_USER_AGENT,
    };
    if (keyPair) headers.DPoP = createDpopProof("POST", url, keyPair, nonce);
    const res = await fetchWithTimeout(url, { method: "POST", headers, body }, timeoutMs);
    const rawText = await res.text().catch(() => "");
    const retryNonce = res.headers.get("dpop-nonce")?.trim();
    const nonceRequested = res.status === 401 || /use_dpop_nonce|invalid_dpop_proof/i.test(rawText);
    if (attempt === 0 && !res.ok && keyPair && retryNonce && nonceRequested) {
      nonce = retryNonce;
      continue;
    }
    let data: ScalableOAuthResult["data"] = {};
    try {
      const parsed: unknown = JSON.parse(rawText);
      if (parsed && typeof parsed === "object") data = parsed as ScalableOAuthResult["data"];
    } catch {
      // corpo vuoto o non JSON (es. risposta di revoca)
    }
    return { ok: res.ok, status: res.status, data };
  }
}

function decodeJwtPart(part: string): Record<string, unknown> | null {
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export interface JwkKey {
  kid?: string;
  kty?: string;
  use?: string;
  alg?: string;
  n?: string;
  e?: string;
}

let cachedJwks: { fetchedAt: number; keys: JwkKey[] } | null = null;
const JWKS_CACHE_TTL_MS = 60 * 60 * 1000;

async function getScalableJwks(forceRefresh = false): Promise<JwkKey[] | null> {
  if (!forceRefresh && cachedJwks && Date.now() - cachedJwks.fetchedAt < JWKS_CACHE_TTL_MS) {
    return cachedJwks.keys;
  }
  try {
    const discoRes = await fetchWithTimeout(`${SCALABLE_ISSUER}/.well-known/openid-configuration`, {
      headers: { "User-Agent": SCALABLE_USER_AGENT },
    }, 5000);
    if (!discoRes.ok) return null;
    const disco = (await discoRes.json()) as { issuer?: string; jwks_uri?: string };
    if (!disco.jwks_uri || disco.issuer?.replace(/\/+$/, "") !== SCALABLE_ISSUER) return null;
    const jwksUrl = new URL(disco.jwks_uri);
    if (jwksUrl.protocol !== "https:") return null;
    const jwksRes = await fetchWithTimeout(jwksUrl.toString(), {
      headers: { "User-Agent": SCALABLE_USER_AGENT },
    }, 5000);
    if (!jwksRes.ok) return null;
    const jwks = (await jwksRes.json()) as { keys?: JwkKey[] };
    if (!Array.isArray(jwks.keys)) return null;
    cachedJwks = { fetchedAt: Date.now(), keys: jwks.keys };
    return jwks.keys;
  } catch {
    return null;
  }
}

/**
 * Valida in modo stretto i claim essenziali di un access token Scalable ricevuto dall'OAuth server:
 * `kid` e algoritmo RS256 obbligatori, issuer atteso, audience (+ `azp` se multi-aud), `exp` obbligatorio,
 * `nbf`/`iat` dentro skew (±60s) e coerenza di person_id.
 */
export function validateScalableJwtClaims(token: string, expectedPersonId?: string | null): { kid: string } {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error("Token Scalable non valido (struttura JWT inattesa).");
  }
  const header = decodeJwtPart(parts[0]);
  const payload = decodeJwtPart(parts[1]);
  if (!header || !payload) {
    throw new Error("Token Scalable non decodificabile.");
  }
  if (header.alg !== "RS256") {
    throw new Error(`Algoritmo JWT non supportato: ${String(header.alg)}`);
  }
  const kid = typeof header.kid === "string" ? header.kid.trim() : "";
  if (!kid) {
    throw new Error("Header JWT privo di 'kid' obbligatorio.");
  }
  const iss = typeof payload.iss === "string" ? payload.iss.replace(/\/+$/, "") : "";
  if (iss !== SCALABLE_ISSUER) {
    throw new Error(`Issuer token non valido: ${String(payload.iss || "assente")}`);
  }
  if (payload.aud === undefined) {
    throw new Error("Audience token Scalable mancante.");
  }
  const audList = (Array.isArray(payload.aud) ? payload.aud : [payload.aud]).map(String);
  if (!audList.includes(SCALABLE_AUDIENCE)) {
    throw new Error("Audience token Scalable non valida.");
  }
  if (audList.length > 1) {
    const azp = typeof payload.azp === "string" ? payload.azp.trim() : "";
    if (azp !== SCALABLE_CLIENT_ID) {
      throw new Error("Claim azp non valido per token multi-audience.");
    }
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
    throw new Error("Claim exp obbligatorio mancante nel token.");
  }
  if (nowSec > payload.exp + 60) {
    throw new Error("Il nuovo access token ricevuto è già scaduto.");
  }
  if (typeof payload.nbf === "number" && nowSec + 60 < payload.nbf) {
    throw new Error("Access token non ancora valido (nbf).");
  }
  if (typeof payload.iat === "number" && payload.iat > nowSec + 60) {
    throw new Error("Claim iat nel futuro oltre la tolleranza consentita.");
  }
  if (expectedPersonId) {
    const pid =
      payload["https://de.scalable.capital/person_id"] ||
      payload["https://de.scalable.capital/personId"] ||
      payload["person_id"];
    if (pid && String(pid) !== expectedPersonId) {
      throw new Error("Il token rinnovato appartiene a un account diverso.");
    }
  }
  return { kid };
}

/**
 * Verifica firma RS256 e parametri JWK (`kty`, `use`, `alg`) contro un set di chiavi JWKS.
 */
export function verifyJwtSignatureWithJwks(token: string, kid: string, keys: JwkKey[]): void {
  const jwk = keys.find((k) => k.kid === kid);
  if (!jwk) {
    throw new Error("Chiave JWKS Scalable non trovata per il token ricevuto.");
  }
  if (jwk.kty !== "RSA" || !jwk.n || !jwk.e) {
    throw new Error("Chiave JWKS Scalable non valida (atteso RSA).");
  }
  if (jwk.use && jwk.use !== "sig") {
    throw new Error("Chiave JWKS Scalable con use non valido.");
  }
  if (jwk.alg && jwk.alg !== "RS256") {
    throw new Error("Chiave JWKS Scalable con algoritmo diverso da RS256.");
  }
  const parts = token.split(".");
  const signingInput = `${parts[0]}.${parts[1]}`;
  const signature = Buffer.from(parts[2], "base64url");
  const publicKey = crypto.createPublicKey({
    key: { kty: "RSA", n: jwk.n, e: jwk.e },
    format: "jwk",
  });
  const ok = crypto.verify("RSA-SHA256", Buffer.from(signingInput, "utf8"), publicKey, signature);
  if (!ok) {
    throw new Error("Verifica firma crittografica JWT Scalable fallita.");
  }
}

/**
 * Verifica stretta claim + firma crittografica RS256 tramite JWKS di Scalable (fail-closed).
 */
export async function verifyScalableAccessToken(token: string, expectedPersonId?: string | null): Promise<void> {
  const { kid } = validateScalableJwtClaims(token, expectedPersonId);
  let keys = await getScalableJwks(false);
  if (keys && !keys.some((k) => k.kid === kid)) {
    // Possibile rotazione chiavi: aggiorna JWKS una volta prima di rifiutare
    keys = await getScalableJwks(true);
  }
  if (!keys || keys.length === 0) {
    throw new Error("Verifica firma JWT non disponibile: impossibile recuperare le chiavi JWKS di Scalable.");
  }
  verifyJwtSignatureWithJwks(token, kid, keys);
}

/**
 * Extracts the user's personId or sub from Scalable Capital JWT tokens.
 */
function extractPersonIdFromToken(token: string, idToken?: string): string | null {
  for (const t of [token, idToken]) {
    if (!t) continue;
    const parts = t.split(".");
    if (parts.length < 2) continue;
    const payload = decodeJwtPart(parts[1]);
    if (!payload) continue;
    const pid =
      payload["https://de.scalable.capital/person_id"] ||
      payload["https://de.scalable.capital/personId"] ||
      payload["person_id"];
    if (pid) return String(pid);
  }
  if (token) {
    const parts = token.split(".");
    if (parts.length >= 2) {
      const payload = decodeJwtPart(parts[1]);
      if (payload?.sub) return String(payload.sub);
    }
  }
  return null;
}

/**
 * Extracts session_id claim from Scalable Capital JWT tokens.
 */
function extractSessionIdFromToken(token?: string, idToken?: string): string | null {
  for (const t of [token, idToken]) {
    if (!t) continue;
    const parts = t.split(".");
    if (parts.length < 2) continue;
    const payload = decodeJwtPart(parts[1]);
    if (!payload) continue;
    const sid =
      payload["https://de.scalable.capital/session_id"] ||
      payload["https://de.scalable.capital/sessionId"] ||
      payload["session_id"] ||
      payload["sessionId"];
    if (sid && typeof sid === "string" && sid.trim().length > 0) {
      return sid.trim();
    }
  }
  return null;
}

/**
 * Checks if a JWT token is expired or will expire within the skew window (default 60 seconds).
 */
function isTokenExpiredOrExpiringSoon(token: string, skewSeconds = 60): boolean {
  const parts = token.split(".");
  if (parts.length < 2) return true;
  const payload = decodeJwtPart(parts[1]);
  if (!payload) return true;
  if (typeof payload.exp === "number") {
    const nowSec = Math.floor(Date.now() / 1000);
    return payload.exp <= nowSec + skewSeconds;
  }
  return false;
}

/**
 * Checks if an HTTP response or GraphQL body indicates an authentication failure (e.g. expired or invalid token).
 * Scalable GraphQL returns HTTP 200 with errors: [{ message: "Missing or invalid credentials" }].
 */
function isScalableAuthError(
  status: number,
  json?: { errors?: Array<{ message?: string; extensions?: { code?: string } }> },
  rawText?: string,
): boolean {
  if (status === 401 || status === 403) return true;
  const errorMessages = (json?.errors || [])
    .map((e) => `${e.message || ""} ${e.extensions?.code || ""}`)
    .join(" ");
  const combined = `${errorMessages} ${rawText || ""}`.toLowerCase();
  return (
    combined.includes("missing or invalid credentials") ||
    combined.includes("unauthenticated") ||
    combined.includes("unauthorized") ||
    combined.includes("invalid token") ||
    combined.includes("invalid_token") ||
    combined.includes("token expired") ||
    combined.includes("jwt expired")
  );
}

/**
 * Segna la sessione come "expired" solo se nel frattempo un'altra richiesta parallela
 * non ha già ruotato con successo il refreshToken in Firestore.
 */
async function markScalableExpiredIfTokenUnchanged(
  db: Firestore,
  userId: string,
  failedRefreshToken?: string,
): Promise<boolean> {
  if (failedRefreshToken) {
    try {
      const secretSnap = await scalableSecretsRef(db, userId).get();
      if (secretSnap.exists) {
        const currentSecrets = decryptSecretFields(secretSnap.data() || {}, SCALABLE_SECRET_KEYS);
        const latestRefresh = typeof currentSecrets.refreshToken === "string" ? currentSecrets.refreshToken : "";
        if (latestRefresh && latestRefresh !== failedRefreshToken) {
          return false;
        }
      }
    } catch {
      // ignore read failure and proceed
    }
  }
  await scalablePublicConfigRef(db, userId)
    .update({
      status: "expired",
      errorMessage: "Sessione scaduta o revocata da Scalable Capital. Effettua nuovamente il login.",
    })
    .catch(() => {});
  return true;
}

interface RefreshLockResult {
  alreadyRefreshed?: {
    accessToken: string;
    refreshToken?: string;
    idToken?: string;
    sessionId?: string;
  };
  acquired: boolean;
  latestRefreshToken: string;
  latestAccessToken?: string;
  latestIdToken?: string;
  latestSessionId?: string;
}

/**
 * Serializza il refresh del token tra istanze concorrenti usando una transazione Firestore
 * su `private/integration_scalable`. Previene doppi usi dello stesso refresh token ruotato.
 */
async function acquireRefreshLock(
  db: Firestore,
  userId: string,
  attemptedRefreshToken: string,
): Promise<RefreshLockResult> {
  const ref = scalableSecretsRef(db, userId);
  // Deve coprire l'intero rinnovo (scambio + nonce + JWKS), altrimenti un'altra istanza riusa lo stesso token
  const LOCK_TTL_MS = 60_000;

  for (let attempt = 0; attempt < 12; attempt++) {
    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const raw = snap.data() || {};
      const decrypted = decryptSecretFields(raw, SCALABLE_SECRET_KEYS);
      const storedRefresh = typeof decrypted.refreshToken === "string" ? decrypted.refreshToken : "";
      if (!storedRefresh) {
        throw new Error("Sessione Scalable non attiva: il conto è stato scollegato.");
      }
      const storedAccess = typeof decrypted.apiToken === "string" ? decrypted.apiToken : undefined;
      const storedId = typeof decrypted.idToken === "string" ? decrypted.idToken : undefined;
      const storedSession = typeof decrypted.sessionId === "string" ? decrypted.sessionId : undefined;

      // Un'altra invocazione ha già ruotato il refresh token e salvato un access token fresco
      if (
        storedRefresh !== attemptedRefreshToken &&
        storedAccess &&
        !isTokenExpiredOrExpiringSoon(storedAccess, 120)
      ) {
        return {
          status: "already_refreshed" as const,
          alreadyRefreshed: {
            accessToken: storedAccess,
            refreshToken: storedRefresh,
            idToken: storedId,
            sessionId: storedSession,
          },
          latestRefreshToken: storedRefresh,
        };
      }

      const lockUntil = Number(raw.refreshLockUntil || 0);
      if (lockUntil > Date.now()) {
        return {
          status: "locked" as const,
          latestRefreshToken: storedRefresh,
        };
      }

      tx.set(ref, { refreshLockUntil: Date.now() + LOCK_TTL_MS }, { merge: true });
      return {
        status: "acquired" as const,
        latestRefreshToken: storedRefresh,
        latestAccessToken: storedAccess,
        latestIdToken: storedId,
        latestSessionId: storedSession,
      };
    });

    if (outcome.status === "already_refreshed") {
      return {
        acquired: false,
        alreadyRefreshed: outcome.alreadyRefreshed,
        latestRefreshToken: outcome.latestRefreshToken,
      };
    }
    if (outcome.status === "acquired") {
      return {
        acquired: true,
        latestRefreshToken: outcome.latestRefreshToken,
        latestAccessToken: outcome.latestAccessToken,
        latestIdToken: outcome.latestIdToken,
        latestSessionId: outcome.latestSessionId,
      };
    }
    await sleep(350);
  }

  // Controllo finale prima di fallire: non procediamo mai senza lock per evitare doppi usi del refresh token
  const finalSnap = await ref.get();
  const finalDecrypted = decryptSecretFields(finalSnap.data() || {}, SCALABLE_SECRET_KEYS);
  const finalRefresh = typeof finalDecrypted.refreshToken === "string" ? finalDecrypted.refreshToken : "";
  const finalAccess = typeof finalDecrypted.apiToken === "string" ? finalDecrypted.apiToken : "";
  if (
    finalRefresh &&
    finalRefresh !== attemptedRefreshToken &&
    finalAccess &&
    !isTokenExpiredOrExpiringSoon(finalAccess, 120)
  ) {
    return {
      acquired: false,
      alreadyRefreshed: {
        accessToken: finalAccess,
        refreshToken: finalRefresh,
        idToken: typeof finalDecrypted.idToken === "string" ? finalDecrypted.idToken : undefined,
        sessionId: typeof finalDecrypted.sessionId === "string" ? finalDecrypted.sessionId : undefined,
      },
      latestRefreshToken: finalRefresh,
    };
  }
  throw new Error("Rinnovo sessione Scalable già in corso: riprova tra qualche secondo.");
}

async function releaseRefreshLock(db: Firestore, userId: string): Promise<void> {
  await scalableSecretsRef(db, userId)
    // update (non set): dopo uno scollegamento il documento non va ricreato
    .update({ refreshLockUntil: FieldValue.delete() })
    .catch(() => {});
}

/**
 * Evita esecuzioni simultanee di syncScalablePortfolio sullo stesso utente (autoSync + click manuale).
 */
async function acquireSyncLock(db: Firestore, userId: string): Promise<void> {
  const ref = scalableSecretsRef(db, userId);
  const SYNC_LOCK_TTL_MS = 90_000;
  const acquired = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.data() || {};
    const until = Number(data.syncLockUntil || 0);
    if (until > Date.now()) {
      return false;
    }
    tx.set(ref, { syncLockUntil: Date.now() + SYNC_LOCK_TTL_MS }, { merge: true });
    return true;
  });
  if (!acquired) {
    throw new HttpsError("aborted", "Sincronizzazione già in corso. Attendi il completamento.");
  }
}

async function releaseSyncLock(db: Firestore, userId: string): Promise<void> {
  await scalableSecretsRef(db, userId)
    // update (non set): dopo uno scollegamento il documento non va ricreato
    .update({ syncLockUntil: FieldValue.delete() })
    .catch(() => {});
}

/**
 * Salva i token rinnovati solo se nel frattempo la sessione salvata è ancora quella da cui è partito
 * il rinnovo. Restituisce false se il conto è stato scollegato o ricollegato: in quel caso non scrive nulla.
 */
export async function persistRotatedSession(
  db: Firestore,
  userId: string,
  expectedRefreshTokens: string[],
  data: Record<string, unknown>,
): Promise<boolean> {
  const secretsRef = scalableSecretsRef(db, userId);
  const publicRef = scalablePublicConfigRef(db, userId);
  const { publicData, secretData } = splitScalableConfig(data);
  return db.runTransaction(async (tx) => {
    const [secretSnap, publicSnap] = await Promise.all([tx.get(secretsRef), tx.get(publicRef)]);
    const stored = decryptSecretFields(secretSnap.data() || {}, SCALABLE_SECRET_KEYS).refreshToken;
    if (!publicSnap.exists || typeof stored !== "string" || !expectedRefreshTokens.includes(stored)) {
      return false;
    }
    tx.set(secretsRef, encryptSecretFields(secretData, SCALABLE_SECRET_KEYS), { merge: true });
    if (Object.keys(publicData).length > 0) tx.update(publicRef, publicData);
    return true;
  });
}

/**
 * Refreshes an expired Scalable Capital access token using DPoP proof, session binding,
 * Firestore concurrency lock, and rotates the refresh token.
 */
export async function refreshScalableToken(
  refreshToken: string,
  keyPair: ScalableKeyPair,
  userId?: string,
  db?: FirebaseFirestore.Firestore,
  currentToken?: string,
  idToken?: string,
  storedSessionId?: string,
): Promise<{ accessToken: string; refreshToken?: string; idToken?: string; sessionId?: string }> {
  let effectiveRefreshToken = refreshToken;
  let effectiveCurrentToken = currentToken;
  let effectiveIdToken = idToken;
  let effectiveSessionId = storedSessionId;
  let lockAcquired = false;

  if (userId && db) {
    const lock = await acquireRefreshLock(db, userId, refreshToken);
    if (lock.alreadyRefreshed) {
      console.log(`[Scalable Token Refresh] Reusing token just refreshed by concurrent call for user ${userId}`);
      return lock.alreadyRefreshed;
    }
    lockAcquired = lock.acquired;
    effectiveRefreshToken = lock.latestRefreshToken || refreshToken;
    effectiveCurrentToken = lock.latestAccessToken || currentToken;
    effectiveIdToken = lock.latestIdToken || idToken;
    effectiveSessionId = lock.latestSessionId || storedSessionId;
  }

  try {
    const sessionId = effectiveSessionId || extractSessionIdFromToken(effectiveCurrentToken, effectiveIdToken);
    const expectedPersonId = effectiveCurrentToken ? extractPersonIdFromToken(effectiveCurrentToken, effectiveIdToken) : null;
    console.log(`[Scalable Token Refresh] Starting refresh for user ${userId || "unknown"}, hasSessionId: ${!!sessionId}`);

    const { ok, status, data } = await postScalableOAuthForm(
      SCALABLE_TOKEN_ENDPOINT,
      {
        grant_type: "refresh_token",
        client_id: SCALABLE_CLIENT_ID,
        refresh_token: effectiveRefreshToken,
        ...(sessionId ? { session_id: sessionId } : {}),
      },
      keyPair,
    );
    const newAccessToken = typeof data.access_token === "string" ? data.access_token : "";
    const newRefreshToken = typeof data.refresh_token === "string" ? data.refresh_token : "";
    const newIdToken = typeof data.id_token === "string" ? data.id_token : "";
    const expiresIn = typeof data.expires_in === "number" ? data.expires_in : undefined;

    if (!ok || !newAccessToken) {
      const errDesc = data.error_description || data.error || `HTTP ${status}`;
      console.error(`[Scalable Token Refresh] Failed (HTTP ${status}):`, data.error || "", data.error_description || "");
      const isInvalidGrant = data.error === "invalid_grant" || errDesc.toLowerCase().includes("invalid_grant");
      const error = new Error(`Token refresh fallito: ${errDesc}`);
      (error as ScalableRefreshError).isInvalidGrant = isInvalidGrant;
      (error as ScalableRefreshError).oauthError = data.error;
      throw error;
    }

    const persist = async (update: Record<string, unknown>) => {
      if (!userId || !db) return;
      let saved: boolean;
      try {
        saved = await persistRotatedSession(
          db,
          userId,
          [effectiveRefreshToken, newRefreshToken].filter(Boolean),
          update,
        );
      } catch (dbErr) {
        console.error("[Scalable Token Refresh] Warning: failed to persist tokens to Firestore:", dbErr);
        return;
      }
      if (!saved) {
        // Conto scollegato durante il rinnovo: i token appena emessi non devono sopravvivere
        await revokeScalableCredentials(newRefreshToken, newAccessToken, keyPair);
        throw new Error("Sessione Scalable non attiva: il conto è stato scollegato durante il rinnovo.");
      }
    };

    // Il vecchio refresh token è già consumato: quello nuovo va salvato prima della verifica, così un
    // JWKS momentaneamente irraggiungibile non costringe a rifare il login. L'access token resta escluso
    // finché non è verificato.
    if (newRefreshToken) await persist({ refreshToken: newRefreshToken });

    await verifyScalableAccessToken(newAccessToken, expectedPersonId);

    console.log(`[Scalable Token Refresh] Successfully refreshed access token. Expires in: ${expiresIn || 3600}s`);

    const newSessionId = extractSessionIdFromToken(newAccessToken, newIdToken) || sessionId;

    await persist({
      apiToken: newAccessToken,
      status: "connected",
      errorMessage: FieldValue.delete(),
      lastTestedAt: new Date().toISOString(),
      ...(newIdToken ? { idToken: newIdToken } : {}),
      ...(newSessionId ? { sessionId: newSessionId } : {}),
      ...(expiresIn ? { tokenExpiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() } : {}),
    });

    return {
      accessToken: newAccessToken,
      refreshToken: newRefreshToken || effectiveRefreshToken,
      idToken: newIdToken || effectiveIdToken,
      sessionId: newSessionId || undefined,
    };
  } finally {
    if (lockAcquired && userId && db) {
      await releaseRefreshLock(db, userId);
    }
  }
}

/**
 * Executes a GraphQL query against Scalable Capital's official broker backend using DPoP authentication.
 * Automatically performs proactive expiration check and reactive error refresh.
 */
async function executeScalableGraphQL(
  query: string,
  variables: Record<string, unknown>,
  operationName: string | undefined,
  keyPair: ScalableKeyPair,
  accessToken: string,
  refreshToken?: string,
  userId?: string,
  db?: FirebaseFirestore.Firestore,
  idToken?: string,
  sessionId?: string,
): Promise<{
  data: ScalableGraphQLResponseData | undefined;
  currentAccessToken: string;
  currentRefreshToken?: string;
  currentIdToken?: string;
  currentSessionId?: string;
}> {
  let currentToken = accessToken;
  let currentRefresh = refreshToken;
  let currentIdToken = idToken;
  let currentSessionId: string | undefined = sessionId || extractSessionIdFromToken(currentToken, currentIdToken) || undefined;

  // 1. Proactive Token Refresh: if expired or expiring within 300 seconds (5 minutes)
  if (currentRefresh && userId && db && isTokenExpiredOrExpiringSoon(currentToken, 300)) {
    try {
      console.log(`[Scalable GraphQL] ${operationName || "query"} - Access token expiring soon, proactively refreshing...`);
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
      console.log("[Scalable GraphQL] Access token proactively refreshed successfully.");
    } catch (proactiveErr) {
      console.warn("[Scalable GraphQL] Proactive token refresh warning, proceeding with current token:", proactiveErr);
    }
  }

  async function sendRequest(token: string, nonce?: string): Promise<Response> {
    const proof = createDpopProof("POST", SCALABLE_GRAPHQL_ENDPOINT, keyPair, nonce, token);
    return fetchWithTimeout(SCALABLE_GRAPHQL_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": SCALABLE_USER_AGENT,
        "Authorization": `DPoP ${token}`,
        "DPoP": proof,
      },
      body: JSON.stringify({
        query,
        variables,
        operationName: operationName || undefined,
        operation_name: operationName || undefined,
      }),
    }, 20_000);
  }

  let res = await sendRequest(currentToken);

  // Handle DPoP nonce retry as required by RFC 9449
  let retryNonce = res.headers.get("dpop-nonce") || res.headers.get("DPoP-Nonce");
  if (retryNonce && (res.status === 400 || res.status === 401)) {
    res = await sendRequest(currentToken, retryNonce);
  }

  let rawText = "";
  let json: { data?: ScalableGraphQLResponseData; errors?: Array<{ message?: string; extensions?: { code?: string } }> } | undefined;
  try {
    rawText = await res.text();
    json = JSON.parse(rawText);
  } catch {
    // not valid json
  }

  console.log(`[Scalable GraphQL] ${operationName || "query"} -> HTTP ${res.status}`);
  if (!res.ok || (json?.errors && json.errors.length > 0)) {
    const messages = (json?.errors || []).map((e) => e.message || "").join(" | ");
    console.log("[Scalable GraphQL] errors:", (messages || `HTTP ${res.status}`).slice(0, 300));
  }

  // If GraphQL response requests a DPoP nonce inside body
  if (rawText.toLowerCase().includes("use_dpop_nonce") || rawText.toLowerCase().includes("invalid_dpop_proof")) {
    retryNonce = res.headers.get("dpop-nonce") || res.headers.get("DPoP-Nonce");
    if (retryNonce) {
      console.log("[Scalable GraphQL] Retrying with server requested DPoP nonce");
      res = await sendRequest(currentToken, retryNonce);
      rawText = await res.text().catch(() => "");
      try {
        json = JSON.parse(rawText);
      } catch {
        json = undefined;
      }
    }
  }

  // 2. Reactive Token Refresh: if status is 401/403 or response indicates invalid/missing credentials
  if (isScalableAuthError(res.status, json, rawText) && currentRefresh && userId && db) {
    console.log(`[Scalable GraphQL] ${operationName || "query"} returned credentials error, attempting reactive token refresh...`);
    try {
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

      res = await sendRequest(currentToken);
      const postRefreshNonce = res.headers.get("dpop-nonce") || res.headers.get("DPoP-Nonce");
      if (postRefreshNonce && (res.status === 400 || res.status === 401)) {
        res = await sendRequest(currentToken, postRefreshNonce);
      }

      rawText = await res.text().catch(() => "");
      try {
        json = JSON.parse(rawText);
      } catch {
        json = undefined;
      }
    } catch (refErr) {
      console.error("[Scalable GraphQL] Reactive token refresh failed during GraphQL execution:", refErr);
      throw refErr;
    }
  }

  if (!res.ok) {
    // Il corpo può contenere dati del conto o credenziali: non finisce in errori e log
    throw new Error(`Scalable GraphQL HTTP ${res.status}`);
  }

  if (json?.errors && json.errors.length > 0 && !json.data) {
    throw new Error(`Scalable GraphQL error: ${json.errors[0]?.message || "Errore sconosciuto"}`);
  }

  return {
    data: json?.data,
    currentAccessToken: currentToken,
    currentRefreshToken: currentRefresh,
    currentIdToken: currentIdToken,
    currentSessionId: currentSessionId || undefined,
  };
}

interface Login2faState {
  enabled: boolean;
  hasApprovedSession: boolean;
}

async function fetchLogin2faState(
  keyPair: ScalableKeyPair,
  accessToken: string,
  personId: string,
): Promise<Login2faState> {
  const result = await executeScalableGraphQL(
    IS_2FA_ON_LOGIN_ENABLED_QUERY,
    { input: { userId: personId } },
    "Is2faOnLoginEnabled",
    keyPair,
    accessToken,
  );
  const is2fa = result.data?.is2faOnLoginEnabled || {};
  return {
    enabled: Boolean(is2fa.enabled),
    hasApprovedSession: Boolean(is2fa.hasApprovedSession),
  };
}

async function start2faOnLogin(
  keyPair: ScalableKeyPair,
  accessToken: string,
  personId: string,
): Promise<string | null> {
  const result = await executeScalableGraphQL(
    START_2FA_ON_LOGIN_MUTATION,
    { input: { userId: personId, deviceName: "CLI", deviceType: "Linux" } },
    "Start2faOnLogin",
    keyPair,
    accessToken,
  );
  return result.data?.start2faOnLogin?.mfaSessionId || null;
}

async function validate2faOnLogin(
  keyPair: ScalableKeyPair,
  accessToken: string,
  personId: string,
  mfaSessionId: string,
): Promise<string | null> {
  const result = await executeScalableGraphQL(
    VALIDATE_2FA_ON_LOGIN_MUTATION,
    { input: { userId: personId, mfaSessionId } },
    "Validate2faOnLogin",
    keyPair,
    accessToken,
  );
  return result.data?.validate2faOnLogin?.status || null;
}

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
async function resolveScalableIds(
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

export type ScalableQuoteSource = "CONSOLIDATED" | "MUNC" | "SEIX" | "XVES";

const ALLOWED_QUOTE_SOURCES = new Set<ScalableQuoteSource>([
  "CONSOLIDATED",
  "MUNC",
  "SEIX",
  "XVES",
]);

export async function readUserScalableQuoteSource(
  db: Firestore,
  userId: string,
): Promise<ScalableQuoteSource> {
  try {
    const prefSnap = await db.doc(`portfolios/${userId}/settings/preferences`).get();
    const raw = String(prefSnap.data()?.scalableQuoteSource || "").toUpperCase() as ScalableQuoteSource;
    return ALLOWED_QUOTE_SOURCES.has(raw) ? raw : "CONSOLIDATED";
  } catch {
    return "CONSOLIDATED";
  }
}

async function fetchScalableOneDayFromChart(
  session: ScalableSessionContext,
  isin: string,
  currentPrice: number,
  userId?: string,
  db?: Firestore,
): Promise<{ dailyChangePercent: number; dailyChange: number } | null> {
  const normalizedIsin = isin.trim().toUpperCase();
  if (!SCALABLE_ISIN_PATTERN.test(normalizedIsin) || currentPrice <= 0) return null;
  try {
    const res = await executeScalableGraphQL(
      BROKER_CHART_QUERY,
      { isin: normalizedIsin, timeFrames: ["INTRADAY"], includeYearToDate: false },
      "BrokerChart",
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

    const seriesList = res.data?.timeSeriesBySecurity || [];
    const oneDay = seriesList.find((s) => s.timeFrame === "INTRADAY") || seriesList[0];
    let refClose = Number(oneDay?.closingReferencePoint?.midPrice || 0);
    if (!Number.isFinite(refClose) || refClose <= 0) {
      // Fallback: chiusura precedente dalla prima candela o dalla serie settimanale
      const todayKey = new Date().toISOString().slice(0, 10);
      const pts = oneDay?.dataPoints || [];
      const prevPt = [...pts].reverse().find((pt) => (pt.timestampUtc?.time || "").slice(0, 10) < todayKey);
      const prevPrice = Number(prevPt?.midPrice || 0);
      if (Number.isFinite(prevPrice) && prevPrice > 0) refClose = prevPrice;
    }
    if (!Number.isFinite(refClose) || refClose <= 0) return null;
    const dailyChange = Math.round((currentPrice - refClose) * 10000) / 10000;
    const dailyChangePercent = Math.round(((currentPrice - refClose) / refClose) * 100 * 10000) / 10000;
    return { dailyChangePercent, dailyChange };
  } catch {
    return null;
  }
}

/**
 * Estrae la variazione percentuale giornaliera (ONE_DAY / INTRADAY / DAY) da quoteTick.performancesByTimeframe.
 * In Scalable `performance` è un rapporto decimale (es. 0.01 = +1.0%).
 */
function extractOneDayChange(
  performances: QuotePerformanceEntry[] | undefined,
  midPrice: number,
): { dailyChangePercent?: number; dailyChange?: number } {
  if (!Array.isArray(performances) || performances.length === 0) return {};
  const priority = ["ONE_DAY", "INTRADAY", "DAY", "1D"];
  let oneDay: QuotePerformanceEntry | undefined;
  for (const tf of priority) {
    oneDay = performances.find((p) => String(p.timeframe || "").toUpperCase() === tf);
    if (oneDay) break;
  }
  if (!oneDay) {
    console.log(
      "[Scalable extractOneDayChange] No daily timeframe in:",
      performances.map((p) => p.timeframe).join(","),
    );
    return {};
  }
  const perf = Number(oneDay.performance);
  if (!Number.isFinite(perf)) return {};
  const dailyChangePercent = Math.round(perf * 100 * 10000) / 10000;
  const rawAbs = Number(oneDay.simpleAbsoluteReturn);
  const dailyChange = Number.isFinite(rawAbs) && rawAbs !== 0 ?
    Math.round(rawAbs * 10000) / 10000 :
    (midPrice > 0 ? Math.round((midPrice - midPrice / (1 + perf)) * 10000) / 10000 : undefined);
  return { dailyChangePercent, dailyChange };
}

function mapScalableInstrumentCategory(type: unknown): string {
  const t = String(type || "").toUpperCase();
  if (t.includes("CRYPTO")) return "Cripto";
  if (t.includes("BOND")) return "Obbligazioni";
  if (t.includes("ETF")) return "ETF";
  return "Azioni";
}

/**
 * Calculates Italian tax loss buckets (Zainetto Fiscale D.Lgs. 461/97) deterministically from transactions.
 */
function calculateTaxReportFromTransactions(
  transactions: ScalableTransactionPayload[],
): ScalableTaxReportPayload {
  const currentYear = new Date().getFullYear();
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const sorted = [...transactions].sort((a, b) => {
    const byDate = a.date.slice(0, 10).localeCompare(b.date.slice(0, 10));
    if (byDate !== 0) return byDate;
    return (a.type === "SELL" ? 1 : 0) - (b.type === "SELL" ? 1 : 0);
  });

  const positions = new Map<string, { quantity: number; cost: number }>();
  const realizedTrades: RealizedTradePayload[] = [];
  const buckets = new Map<number, TaxLossBucketPayload>();
  let realizedGainsCurrentYear = 0;
  let realizedLossesCurrentYear = 0;

  for (const tx of sorted) {
    const key = (tx.isin || tx.symbol).toUpperCase();
    const pos = positions.get(key) || { quantity: 0, cost: 0 };
    positions.set(key, pos);
    const fee = Number(tx.fee || 0);
    if (tx.type !== "SELL") {
      pos.quantity += tx.quantity;
      pos.cost += tx.quantity * tx.price + fee;
      continue;
    }
    if (tx.quantity > pos.quantity + 0.000001) {
      positions.set(key, { quantity: 0, cost: 0 });
      continue;
    }
    const costBasis = (pos.cost / pos.quantity) * tx.quantity;
    pos.quantity -= tx.quantity;
    pos.cost -= costBasis;
    const gain = round2(tx.quantity * tx.price - fee - costBasis);
    const year = Number(tx.date.slice(0, 4));
    const isFund = /\b(ETF|FUND)\b/i.test(tx.category || "") || /\b(ETF|UCITS)\b/i.test(tx.name || "");

    if (year === currentYear) {
      if (gain < 0) realizedLossesCurrentYear += -gain;
      else if (!isFund) realizedGainsCurrentYear += gain;
    }
    if (gain < 0) {
      const bucket = buckets.get(year) || {
        yearCreated: year, yearExpires: year + 4, initialAmount: 0, remainingAmount: 0,
        compensatedAmount: 0, isExpiringThisYear: false, status: "ACTIVE" as const,
      };
      bucket.initialAmount = round2(bucket.initialAmount - gain);
      bucket.remainingAmount = round2(bucket.remainingAmount - gain);
      buckets.set(year, bucket);
    } else if (gain > 0 && !isFund) {
      let left = gain;
      const usable = Array.from(buckets.values())
        .filter((b) => b.yearCreated <= year && b.yearExpires >= year && b.remainingAmount > 0.005)
        .sort((a, b) => a.yearCreated - b.yearCreated);
      for (const b of usable) {
        if (left <= 0.005) break;
        const used = Math.min(b.remainingAmount, left);
        b.remainingAmount = round2(b.remainingAmount - used);
        b.compensatedAmount = round2(b.compensatedAmount + used);
        left -= used;
      }
    }

    realizedTrades.push({
      id: `rt_${tx.id}`,
      symbol: tx.symbol,
      name: tx.name,
      date: tx.date,
      quantity: tx.quantity,
      salePrice: tx.price,
      costBasis: round2(costBasis),
      realizedGainOrLoss: gain,
      isLoss: gain < 0,
      category: tx.category || "Azioni",
    });
  }

  const bucketList = Array.from(buckets.values()).map((b) => {
    const status: TaxLossBucketPayload["status"] = b.remainingAmount <= 0.005 ?
      "COMPENSATED" :
      (b.yearExpires < currentYear ? "EXPIRED" : "ACTIVE");
    return { ...b, status, isExpiringThisYear: status === "ACTIVE" && b.yearExpires === currentYear };
  }).sort((a, b) => a.yearCreated - b.yearCreated);
  const active = bucketList.filter((b) => b.status === "ACTIVE");
  const totalActiveLosses = round2(active.reduce((sum, b) => sum + b.remainingAmount, 0));

  return {
    totalActiveLosses,
    potentialTaxSavings: round2(totalActiveLosses * 0.26),
    lossesExpiringThisYear: round2(active.filter((b) => b.isExpiringThisYear).reduce((s, b) => s + b.remainingAmount, 0)),
    realizedGainsCurrentYear: round2(realizedGainsCurrentYear),
    realizedLossesCurrentYear: round2(realizedLossesCurrentYear),
    netRealizedCurrentYear: round2(realizedGainsCurrentYear - realizedLossesCurrentYear),
    buckets: bucketList,
    realizedTrades,
    lastCalculatedAt: new Date().toISOString(),
    source: "calculated",
  };
}

function parseSavingsPlansFromBrokerData(
  brokerPortfolio: NonNullable<ScalableGraphQLResponseData["account"]>["brokerPortfolio"],
): ScalableSavingsPlanPayload[] {
  const plans: ScalableSavingsPlanPayload[] = [];
  const spItems = brokerPortfolio?.inventory?.items || [];
  for (const item of spItems) {
    const plan = item.inventory?.savingsPlan;
    if (plan && Number(plan.amount) > 0) {
      plans.push({
        id: `sp_${item.isin || "plan"}`,
        symbol: item.isin || "UNKNOWN",
        name: item.name || item.isin || "Piano Scalable",
        amount: Number(plan.amount),
        frequency: (plan.frequency?.toLowerCase() as ScalableSavingsPlanPayload["frequency"]) || "monthly",
        dayOfMonth: Number(plan.dayOfTheMonth || 2),
        nextExecutionDate: plan.nextExecutionDate?.date || "",
        status: "ACTIVE",
      });
    }
  }
  const cryptoCoins = brokerPortfolio?.crypto?.coins || [];
  for (const coin of cryptoCoins) {
    const amt = Number(coin.savingsPlanAmount || 0);
    if (amt > 0 && coin.ticker) {
      plans.push({
        id: `sp_crypto_${coin.ticker.toUpperCase()}`,
        symbol: coin.ticker.toUpperCase(),
        name: coin.name || coin.ticker.toUpperCase(),
        amount: amt,
        frequency: "monthly",
        dayOfMonth: 2,
        nextExecutionDate: "",
        status: "ACTIVE",
      });
    }
  }
  return plans;
}

function parsePriceAlertsFromBrokerData(
  securityAlertsData: ScalableGraphQLResponseData | undefined,
  cryptoAlertsData?: ScalableGraphQLResponseData,
): ScalablePriceAlertPayload[] {
  const alerts: ScalablePriceAlertPayload[] = [];
  const instruments = securityAlertsData?.account?.brokerPortfolio?.priceAlerts?.itemsPerInstrument || [];
  for (const inst of instruments) {
    for (const item of inst.items || []) {
      alerts.push({
        id: item.id || `sc_alert_${alerts.length}`,
        symbol: item.security?.isin || "UNKNOWN",
        name: item.security?.name || item.security?.isin || "Alert Scalable",
        targetPrice: Number(item.price || 0),
        direction: String(item.direction).toUpperCase().includes("ABOVE") ? "ABOVE" : "BELOW",
        status: item.isActive ? (item.triggeredTimestamp ? "TRIGGERED" : "ACTIVE") : "DISABLED",
        createdAt: new Date().toISOString(),
        ...(item.triggeredTimestamp?.time ? { triggeredAt: item.triggeredTimestamp.time } : {}),
      });
    }
  }
  const cryptoInstruments = cryptoAlertsData?.account?.brokerPortfolio?.crypto?.priceAlerts?.itemsPerInstrument || [];
  for (const inst of cryptoInstruments) {
    for (const item of inst.items || []) {
      alerts.push({
        id: item.id || `sc_crypto_alert_${alerts.length}`,
        symbol: (item.coin?.ticker || "CRYPTO").toUpperCase(),
        name: item.coin?.name || item.coin?.ticker || "Alert Crypto Scalable",
        targetPrice: Number(item.price || 0),
        direction: String(item.direction).toUpperCase().includes("ABOVE") ? "ABOVE" : "BELOW",
        status: item.isActive ? (item.triggeredTimestamp ? "TRIGGERED" : "ACTIVE") : "DISABLED",
        createdAt: new Date().toISOString(),
        ...(item.triggeredTimestamp?.time ? { triggeredAt: item.triggeredTimestamp.time } : {}),
      });
    }
  }
  return alerts;
}

export interface ScalableWatchlistItemPayload {
  isin: string;
  name: string;
  type: string;
  currentPrice?: number;
  dailyChangePercent?: number;
  ytdChangePercent?: number;
  isOutdated?: boolean;
  currency?: string;
}

export interface ScalablePortfolioGroupPayload {
  id: string;
  name: string;
  description?: string;
  isins: string[];
}

function parseWatchlistFromBrokerData(
  data: ScalableGraphQLResponseData | undefined,
): ScalableWatchlistItemPayload[] {
  const items = data?.account?.brokerPortfolio?.watchlist?.items || [];
  return items
    .filter((item): item is { isin: string; name?: string; type?: string; quoteTick?: { midPrice?: number; currency?: string; isOutdated?: boolean; performancesByTimeframe?: QuotePerformanceEntry[] } } => Boolean(item.isin))
    .map((item) => {
      const midPrice = Number(item.quoteTick?.midPrice || 0);
      const { dailyChangePercent } = extractOneDayChange(item.quoteTick?.performancesByTimeframe, midPrice);
      const ytdChangePercent = yearToDatePercent(item.quoteTick?.performancesByTimeframe);
      return {
        isin: item.isin.toUpperCase(),
        name: item.name || item.isin,
        type: item.type || "ETF",
        ...(midPrice > 0 ? { currentPrice: Math.round(midPrice * 10000) / 10000 } : {}),
        ...(dailyChangePercent !== undefined ? { dailyChangePercent } : {}),
        ...(ytdChangePercent !== undefined ? { ytdChangePercent } : {}),
        ...(item.quoteTick?.isOutdated === true ? { isOutdated: true } : {}),
        currency: (item.quoteTick?.currency || "EUR").toUpperCase(),
      };
    });
}

function parsePortfolioGroupsFromBrokerData(
  data: ScalableGraphQLResponseData | undefined,
): ScalablePortfolioGroupPayload[] {
  const items = data?.account?.brokerPortfolio?.inventory?.portfolioGroups?.items || [];
  return items
    .filter((g) => Boolean(g.details?.name))
    .map((g, idx) => {
      const description = g.details?.description?.trim();
      return {
        id: g.details?.id || g.id || `sc_grp_${idx}`,
        name: String(g.details?.name || "").trim(),
        ...(description ? { description } : {}),
        isins: (g.items || [])
          .map((it) => it.isin?.toUpperCase())
          .filter((isin): isin is string => Boolean(isin)),
      };
    })
    .filter((g) => g.name.length > 0);
}

export interface FixedTermAccountSummary {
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

/** Parti della sincronizzazione che possono fallire da sole: in quel caso restano validi i dati precedenti. */
export type ScalableSyncSection =
  | "limits"
  | "transactions"
  | "cashEvents"
  | "savingsPlans"
  | "priceAlerts"
  | "overnight"
  | "fixedTerm"
  | "watchlist"
  | "portfolioGroups"
  | "wealth"
  | "retirement";

/**
 * Fetches holdings, limits, transactions (paginated + crypto + cash + details),
 * savings plans, price alerts, watchlist, portfolio groups, and overnight/fixed-term savings via Scalable GraphQL.
 */
export async function fetchScalablePortfolioViaGraphQL(
  keyPair: ScalableKeyPair,
  accessToken: string,
  refreshToken?: string,
  userId?: string,
  db?: FirebaseFirestore.Firestore,
  idToken?: string,
  sessionId?: string,
  preferredPortfolioId?: string,
): Promise<{
  transactions: ScalableTransactionPayload[];
  cashEvents: ScalableCashEventPayload[];
  savingsPlans: ScalableSavingsPlanPayload[];
  priceAlerts: ScalablePriceAlertPayload[];
  watchlist: ScalableWatchlistItemPayload[];
  portfolioGroups: ScalablePortfolioGroupPayload[];
  taxReport: ScalableTaxReportPayload | null;
  failedSections: ScalableSyncSection[];
  portfolioSeries?: NonNullable<NonNullable<ScalableGraphQLResponseData["account"]>["brokerPortfolio"]>["timeseries"];
  cryptoIsins?: string[];
  cashBalance: number;
  buyingPower?: {
    cashAvailableToInvest?: number;
    pendingBuyOrdersAmount?: number;
    pendingSavingsPlanAmount?: number;
    estimatedTaxes?: number;
    loaned?: number;
  };
  overnight?: {
    balance: number;
    interestRate?: number;
    accruedAmount?: number;
    estimatedNextPayoutAmount?: number;
    nextPayoutDate?: string;
    lifetimeAccruedAmount?: number;
    interestBearingAmount?: number;
  };
  fixedTermBalance?: number;
  fixedTermAccounts?: FixedTermAccountSummary[];
  wealthPortfolios: WealthPortfolioSummary[];
  retirementAccounts: RetirementAccountSummary[];
  holdings: Array<{
    isin: string;
    name: string;
    quantity: number;
    currentPrice: number;
    averagePrice: number;
    valuation: number;
    dailyChangePercent?: number;
    dailyChange?: number;
    ytdChangePercent?: number;
    isOutdated?: boolean;
    marketTime?: string;
    currency: string;
    category: string;
    instrumentType: string | null;
  }>;
  accountId: string;
  portfolioId: string;
  availablePortfolioIds: string[];
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  sessionId?: string;
}> {
  const resolved = await resolveScalableIds(
    keyPair,
    accessToken,
    refreshToken,
    userId,
    db,
    idToken,
    sessionId,
    preferredPortfolioId,
  );
  const accountId = resolved.accountId;
  const portfolioId = resolved.portfolioId;
  const availablePortfolioIds = resolved.availablePortfolioIds;
  let currentToken = resolved.accessToken;
  let currentRefresh = resolved.refreshToken;
  let currentIdToken = resolved.idToken;
  let currentSessionId = resolved.sessionId;

  const quoteSource = (db && userId) ? await readUserScalableQuoteSource(db, userId) : "CONSOLIDATED";

  const failedSections = new Set<ScalableSyncSection>();
  let cashBalance = 0;
  let buyingPowerSummary: {
    cashAvailableToInvest?: number;
    pendingBuyOrdersAmount?: number;
    pendingSavingsPlanAmount?: number;
    estimatedTaxes?: number;
    loaned?: number;
  } | undefined;
  let rawHoldings: NonNullable<NonNullable<NonNullable<ScalableGraphQLResponseData["account"]>["brokerPortfolio"]>["inventory"]>["items"];
  let rawCryptoCoins: NonNullable<NonNullable<NonNullable<NonNullable<ScalableGraphQLResponseData["account"]>["brokerPortfolio"]>["crypto"]>["coins"]>;
  const transactions: ScalableTransactionPayload[] = [];
  const cashEvents: ScalableCashEventPayload[] = [];
  let savingsPlans: ScalableSavingsPlanPayload[] = [];
  let priceAlerts: ScalablePriceAlertPayload[] = [];

  // 1. Fetch Limits / Cash / Buying Power
  try {
    const res = await executeScalableGraphQL(
      BROKER_LIMITS_QUERY,
      { accountId, portfolioId },
      "BrokerLimits",
      keyPair,
      currentToken,
      currentRefresh,
      userId,
      db,
      currentIdToken,
      currentSessionId,
    );
    currentToken = res.currentAccessToken;
    currentRefresh = res.currentRefreshToken;
    currentIdToken = res.currentIdToken;
    currentSessionId = res.currentSessionId;
    const bp = res.data?.account?.brokerPortfolio?.payments?.buyingPower;
    if (bp?.cashBalance !== undefined && bp?.cashBalance !== null) {
      cashBalance = Number(bp.cashBalance);
    } else {
      failedSections.add("limits");
    }
    if (bp) {
      buyingPowerSummary = {
        cashAvailableToInvest: bp.cashAvailableToInvest !== undefined ? Number(bp.cashAvailableToInvest) : undefined,
        pendingBuyOrdersAmount: bp.pendingBuyOrdersAmount !== undefined ? Number(bp.pendingBuyOrdersAmount) : undefined,
        pendingSavingsPlanAmount: bp.pendingSavingsPlanAmount !== undefined ? Number(bp.pendingSavingsPlanAmount) : undefined,
        estimatedTaxes: bp.estimatedTaxes !== undefined ? Number(bp.estimatedTaxes) : undefined,
        loaned: bp.loaned !== undefined ? Number(bp.loaned) : undefined,
      };
    }
  } catch (err) {
    console.warn("Scalable Limits query warning:", err);
    failedSections.add("limits");
  }

  // 2. Fetch Holdings (securities + crypto coins): senza posizioni la sincronizzazione si ferma,
  // perché i movimenti importati avrebbero nomi e simboli sbagliati
  {
    const res = await executeScalableGraphQL(
      BROKER_HOLDINGS_QUERY,
      { accountId, portfolioId, includeYearToDate: true, quoteSource },
      "BrokerHoldings",
      keyPair,
      currentToken,
      currentRefresh,
      userId,
      db,
      currentIdToken,
      currentSessionId,
    );
    currentToken = res.currentAccessToken;
    currentRefresh = res.currentRefreshToken;
    currentIdToken = res.currentIdToken;
    currentSessionId = res.currentSessionId;
    const holdingsPortfolio = res.data?.account?.brokerPortfolio;
    if (!Array.isArray(holdingsPortfolio?.inventory?.items)) {
      throw new Error("Scalable GraphQL: posizioni assenti nella risposta.");
    }
    rawHoldings = holdingsPortfolio.inventory.items;
    rawCryptoCoins = res.data?.account?.brokerPortfolio?.crypto?.coins || [];
    console.log(`[Scalable Holdings] Fetched ${rawHoldings.length} securities, ${rawCryptoCoins.length} crypto`);
  }

  // Lookup map of ISIN -> Holding info + Crypto Ticker -> Backing ETP ISIN
  const isinToHolding = new Map<string, { name: string; type: string; midPrice: number; fifoPrice: number }>();
  for (const h of rawHoldings) {
    if (h.isin) {
      const qty = Number(h.inventory?.position?.filled || 0);
      const fifo = Number(h.inventory?.position?.fifoPrice || 0);
      const mid = Number(h.quoteTick?.midPrice || 0);
      const val = Number(h.portfolioIsinPerformance?.valuation || 0);
      const priceFromVal = (qty > 0 && val > 0) ? (val / qty) : 0;
      const bestPrice = mid > 0 ? mid : (priceFromVal > 0 ? priceFromVal : fifo);
      isinToHolding.set(h.isin, {
        name: h.name || h.isin,
        type: h.type || "Azioni",
        midPrice: bestPrice,
        fifoPrice: fifo,
      });
    }
  }
  const cryptoTickerToInfo = new Map<string, { name: string; isin?: string }>();
  for (const coin of rawCryptoCoins) {
    const ticker = (coin.ticker || "").toUpperCase();
    if (ticker) {
      cryptoTickerToInfo.set(ticker, {
        name: coin.name || ticker,
        isin: coin.inventory?.isin || undefined,
      });
    }
  }

  // 3. Fetch Transactions with full cursor pagination (securities + non-trade + ELTIF + cash + crypto)
  try {
    let brokerCursor: string | null = null;
    let cryptoCursor: string | null = null;
    let fetchBroker = true;
    let fetchCrypto = true;
    const seenTxIds = new Set<string>();

    for (let page = 0; page < MAX_TX_PAGES && (fetchBroker || fetchCrypto); page++) {
      const res = await executeScalableGraphQL(
        BROKER_TRANSACTIONS_QUERY,
        {
          accountId,
          portfolioId,
          brokerInput: { pageSize: 100, cursor: fetchBroker ? brokerCursor : null },
          cryptoInput: { pageSize: 100, cursor: fetchCrypto ? cryptoCursor : null },
          includeSecurities: fetchBroker,
          includeCrypto: fetchCrypto,
        },
        "BrokerTransactions",
        keyPair,
        currentToken,
        currentRefresh,
        userId,
        db,
        currentIdToken,
        currentSessionId,
      );
      currentToken = res.currentAccessToken;
      currentRefresh = res.currentRefreshToken;
      currentIdToken = res.currentIdToken;
      currentSessionId = res.currentSessionId;

      if (fetchBroker) {
        const more = res.data?.account?.brokerPortfolio?.moreTransactions;
        if (!Array.isArray(more?.transactions)) {
          throw new Error("Scalable GraphQL: movimenti assenti nella risposta.");
        }
        const rawTxs = more.transactions;
        for (const tx of rawTxs) {
          if (tx.isCancellation) continue;
          if (tx.status && NON_EXECUTED_TX_STATUS.test(String(tx.status))) continue;
          const txId = tx.id || `sc_tx_${transactions.length}_${cashEvents.length}`;
          if (seenTxIds.has(txId)) continue;
          seenTxIds.add(txId);

          if (tx.__typename === "BrokerSecurityTransactionSummary" || tx.securityTransactionType) {
            const qty = Math.abs(Number(tx.quantity || 0));
            const amt = Math.abs(Number(tx.amount || 0));
            const price = qty > 0 ? amt / qty : amt;
            const isSell = String(tx.side || tx.securityTransactionType || "").toUpperCase().includes("SELL");
            if (qty > 0 && price > 0) {
              const holdingInfo = tx.isin ? isinToHolding.get(tx.isin) : undefined;
              const name = holdingInfo?.name || tx.description || tx.isin || "Asset Scalable";
              transactions.push({
                id: txId,
                symbol: tx.isin || "UNKNOWN",
                name,
                quantity: qty,
                price: Math.round(price * 10000) / 10000,
                date: tx.lastEventDateTime || new Date().toISOString(),
                type: isSell ? "SELL" : "BUY",
                isin: tx.isin,
                currency: tx.currency || "EUR",
                category: mapScalableInstrumentCategory(holdingInfo?.type),
                needsDetailsLookup: Boolean(tx.id),
              });
            }
          } else if (tx.__typename === "BrokerEltifTransactionSummary") {
            const qty = Math.abs(Number(tx.eltifQuantity || 0));
            const amt = Math.abs(Number(tx.amount || 0));
            const price = qty > 0 ? amt / qty : amt;
            const isSell = String(tx.side || tx.securityTransactionType || "").toUpperCase().includes("SELL");
            if (qty > 0 && price > 0 && tx.isin) {
              const holdingInfo = isinToHolding.get(tx.isin);
              transactions.push({
                id: txId,
                symbol: tx.isin,
                name: holdingInfo?.name || tx.description || tx.isin,
                quantity: qty,
                price: Math.round(price * 10000) / 10000,
                date: tx.lastEventDateTime || new Date().toISOString(),
                type: isSell ? "SELL" : "BUY",
                isin: tx.isin,
                currency: tx.currency || "EUR",
                category: "Azioni",
              });
            }
          } else if (tx.__typename === "BrokerNonTradeSecurityTransactionSummary" && tx.isin) {
            const qty = Math.abs(Number(tx.quantity || 0));
            const amt = Math.abs(Number(tx.amount || 0));
            const kind = String(tx.nonTradeSecurityTransactionType || "").toUpperCase();
            if (qty > 0 && (kind.includes("IN") || kind.includes("OUT"))) {
              const holdingInfo = isinToHolding.get(tx.isin);
              const fallbackPrice = holdingInfo?.fifoPrice || holdingInfo?.midPrice || 0;
              const price = amt > 0 ? amt / qty : fallbackPrice;
              if (price > 0) {
                transactions.push({
                  id: txId,
                  symbol: tx.isin,
                  name: holdingInfo?.name || tx.description || tx.isin,
                  quantity: qty,
                  price: Math.round(price * 10000) / 10000,
                  date: tx.lastEventDateTime || new Date().toISOString(),
                  type: kind.includes("OUT") ? "SELL" : "BUY",
                  isin: tx.isin,
                  currency: tx.currency || "EUR",
                  category: mapScalableInstrumentCategory(holdingInfo?.type),
                });
              }
            }
          } else if (tx.__typename === "BrokerCashTransactionSummary" || tx.cashTransactionType) {
            const amt = Number(tx.amount || 0);
            if (Number.isFinite(amt) && amt !== 0) {
              cashEvents.push({
                id: txId,
                type: String(tx.cashTransactionType || tx.type || "CASH").toUpperCase(),
                amount: Math.round(amt * 100) / 100,
                currency: (tx.currency || "EUR").toUpperCase(),
                date: tx.lastEventDateTime || new Date().toISOString(),
                ...(tx.description ? { description: tx.description } : {}),
                ...(tx.relatedIsin ? { relatedIsin: tx.relatedIsin } : {}),
              });
            }
          }
        }
        const nextCursor = more.cursor || null;
        if (!nextCursor || nextCursor === brokerCursor || rawTxs.length === 0) {
          fetchBroker = false;
        } else {
          brokerCursor = nextCursor;
        }
      }

      if (fetchCrypto) {
        const cMore = res.data?.account?.brokerPortfolio?.crypto?.moreTransactions;
        const rawCryptoTxs = cMore?.transactions || [];
        for (const ctx of rawCryptoTxs) {
          if (ctx.status && NON_EXECUTED_TX_STATUS.test(String(ctx.status))) continue;
          const txId = ctx.id ? `crypto_${ctx.id}` : `sc_crypto_tx_${transactions.length}`;
          if (seenTxIds.has(txId)) continue;
          seenTxIds.add(txId);

          const ticker = (ctx.ticker || "").toUpperCase();
          const qty = Math.abs(Number(ctx.coinQuantity ?? ctx.quantity ?? 0));
          const amt = Math.abs(Number(ctx.amount || 0));
          const price = qty > 0 ? amt / qty : amt;
          const kind = String(ctx.side || ctx.securityTransactionType || ctx.nonTradeSecurityTransactionType || "").toUpperCase();
          const isSell = kind.includes("SELL") || kind.includes("OUT");
          if (qty > 0 && price > 0 && ticker) {
            const coinInfo = cryptoTickerToInfo.get(ticker);
            transactions.push({
              id: txId,
              symbol: coinInfo?.isin || `${ticker}-EUR`,
              name: coinInfo?.name || ctx.description || ticker,
              quantity: qty,
              price: Math.round(price * 10000) / 10000,
              date: ctx.lastEventDateTime || new Date().toISOString(),
              type: isSell ? "SELL" : "BUY",
              isin: coinInfo?.isin,
              currency: ctx.currency || "EUR",
              category: "Cripto",
            });
          }
        }
        const nextCCursor = cMore?.cursor || null;
        if (!nextCCursor || nextCCursor === cryptoCursor || rawCryptoTxs.length === 0) {
          fetchCrypto = false;
        } else {
          cryptoCursor = nextCCursor;
        }
      }
    }
  } catch (err) {
    console.warn("Scalable Transactions query warning:", err);
    failedSections.add("transactions");
    failedSections.add("cashEvents");
  }

  // Arricchimento fee, tasse e averagePrice reale via BrokerTransactionDetails sui movimenti recenti
  if (db && userId) {
    try {
      const existingSnap = await db.collection(`portfolios/${userId}/transactions`)
        .where("source", "==", "scalable_mcp")
        .get();
      const alreadyDetailedIds = new Set<string>();
      const existingFeeByExternalId = new Map<string, { fee?: number; taxes?: number; price?: number }>();
      existingSnap.forEach((docSnap) => {
        const d = docSnap.data();
        const extId = typeof d.externalId === "string" ? d.externalId : "";
        if (extId && d.detailsSynced === true) {
          alreadyDetailedIds.add(extId);
          existingFeeByExternalId.set(extId, {
            fee: typeof d.fee === "number" ? d.fee : undefined,
            taxes: typeof d.taxes === "number" ? d.taxes : undefined,
            price: typeof d.purchasePrice === "number" ? d.purchasePrice : undefined,
          });
        }
      });

      for (const tx of transactions) {
        const cached = existingFeeByExternalId.get(tx.id);
        if (cached) {
          if (cached.fee !== undefined) tx.fee = cached.fee;
          if (cached.taxes !== undefined) tx.taxes = cached.taxes;
          if (cached.price !== undefined && cached.price > 0) tx.price = cached.price;
        }
      }

      const toInspect = transactions
        .filter((tx) => tx.needsDetailsLookup && !alreadyDetailedIds.has(tx.id))
        .sort((a, b) => b.date.localeCompare(a.date))
        .slice(0, MAX_TX_DETAILS_PER_SYNC);

      for (let i = 0; i < toInspect.length; i += 5) {
        const slice = toInspect.slice(i, i + 5);
        const detResults = await Promise.allSettled(
          slice.map(async (tx) => {
            const detRes = await executeScalableGraphQL(
              BROKER_TRANSACTION_DETAILS_QUERY,
              { accountId, portfolioId, transactionId: tx.id },
              "BrokerTransactionDetails",
              keyPair,
              currentToken,
              currentRefresh,
              userId,
              db,
              currentIdToken,
              currentSessionId,
            );
            const det = detRes.data?.account?.brokerPortfolio?.transactionDetails;
            if (det) {
              const feeVal = Number(
                det.fee ?? det.transactionalFee ?? det.tradeTransactionAmounts?.transactionFee ?? 0,
              );
              const taxVal = Number(
                det.taxes ?? det.aggregatedTransactionTaxes?.totalTax ?? det.tradeTransactionAmounts?.taxAmount ?? 0,
              );
              const avgPrice = Number(det.averagePrice || 0);
              if (Number.isFinite(feeVal) && feeVal >= 0) tx.fee = Math.round(feeVal * 100) / 100;
              if (Number.isFinite(taxVal) && taxVal >= 0) tx.taxes = Math.round(taxVal * 100) / 100;
              if (Number.isFinite(avgPrice) && avgPrice > 0) tx.price = Math.round(avgPrice * 10000) / 10000;
            }
            return detRes;
          }),
        );
        for (const r of detResults) {
          if (r.status === "fulfilled") {
            currentToken = r.value.currentAccessToken;
            if (r.value.currentRefreshToken) currentRefresh = r.value.currentRefreshToken;
            if (r.value.currentIdToken) currentIdToken = r.value.currentIdToken;
            if (r.value.currentSessionId) currentSessionId = r.value.currentSessionId;
          }
        }
      }
    } catch (detErr) {
      console.warn("Scalable TransactionDetails enrichment skipped:", detErr);
    }
  }

  // Map processed holdings with live Scalable quote tick & ONE_DAY performance
  const holdings: Array<{
    isin: string;
    name: string;
    quantity: number;
    currentPrice: number;
    averagePrice: number;
    valuation: number;
    dailyChangePercent?: number;
    dailyChange?: number;
    ytdChangePercent?: number;
    isOutdated?: boolean;
    marketTime?: string;
    currency: string;
    category: string;
    instrumentType: string | null;
  }> = [];

  // Acquisti sintetici solo se Scalable conferma che non ci sono movimenti: dopo un errore di rete
  // duplicherebbero le posizioni già importate
  const synthesizeFromHoldings = transactions.length === 0 && !failedSections.has("transactions");

  for (const item of rawHoldings) {
    const qty = Number(item.inventory?.position?.filled || 0);
    const fifo = Number(item.inventory?.position?.fifoPrice || 0);
    const mid = Number(item.quoteTick?.midPrice || 0);
    const val = Number(item.portfolioIsinPerformance?.valuation || 0);
    const priceFromValuation = (qty > 0 && val > 0) ? (val / qty) : 0;
    const currentPrice = mid > 0 ? mid : (priceFromValuation > 0 ? priceFromValuation : fifo);
    const finalValuation = val > 0 ? val : (qty * currentPrice);
    const curr = (item.quoteTick?.currency || item.portfolioIsinPerformance?.currency || "EUR").toUpperCase();
    const cat = mapScalableInstrumentCategory(item.type);
    const marketTime = item.quoteTick?.timestampUtc?.time || undefined;
    let { dailyChangePercent, dailyChange } = extractOneDayChange(
      item.quoteTick?.performancesByTimeframe,
      currentPrice,
    );
    if (dailyChangePercent === undefined && item.isin && currentPrice > 0) {
      const chartDaily = await fetchScalableOneDayFromChart(
        {
          keyPair,
          accountId,
          portfolioId,
          accessToken: currentToken,
          refreshToken: currentRefresh,
          idToken: currentIdToken,
          sessionId: currentSessionId,
        },
        item.isin,
        currentPrice,
        userId,
        db,
      );
      if (chartDaily) {
        dailyChangePercent = chartDaily.dailyChangePercent;
        dailyChange = chartDaily.dailyChange;
      }
    }

    if (item.isin) {
      holdings.push({
        isin: item.isin,
        name: item.name || item.isin,
        quantity: qty,
        currentPrice: Math.round(currentPrice * 10000) / 10000,
        averagePrice: fifo > 0 ? fifo : (Math.round(currentPrice * 10000) / 10000),
        valuation: Math.round(finalValuation * 100) / 100,
        dailyChangePercent,
        dailyChange,
        ytdChangePercent: yearToDatePercent(item.quoteTick?.performancesByTimeframe),
        isOutdated: item.quoteTick?.isOutdated,
        marketTime,
        currency: curr,
        category: cat,
        instrumentType: item.type ? String(item.type) : null,
      });

      if (synthesizeFromHoldings && qty > 0) {
        transactions.push({
          id: `holding_${item.isin}`,
          symbol: item.isin,
          name: item.name || item.isin,
          quantity: qty,
          price: fifo > 0 ? fifo : (Math.round(currentPrice * 10000) / 10000),
          date: new Date().toISOString(),
          type: "BUY",
          isin: item.isin,
          currency: curr,
          category: cat,
        });
      }
    }
  }

  // 4. Fetch Savings Plans (PAC + crypto)
  try {
    const res = await executeScalableGraphQL(
      BROKER_SAVINGS_PLANS_QUERY,
      { accountId, portfolioId },
      "BrokerSavingsPlans",
      keyPair,
      currentToken,
      currentRefresh,
      userId,
      db,
      currentIdToken,
      currentSessionId,
    );
    currentToken = res.currentAccessToken;
    currentRefresh = res.currentRefreshToken;
    currentIdToken = res.currentIdToken;
    currentSessionId = res.currentSessionId;
    if (!res.data?.account?.brokerPortfolio) throw new Error("Scalable GraphQL: piani assenti nella risposta.");
    savingsPlans = parseSavingsPlansFromBrokerData(res.data.account.brokerPortfolio);
  } catch (err) {
    console.warn("Scalable Savings Plans query warning:", err);
    failedSections.add("savingsPlans");
  }

  // 5. Fetch Price Alerts (securities + crypto)
  try {
    const [secRes, cryptoRes] = await Promise.all([
      executeScalableGraphQL(
        BROKER_PRICE_ALERTS_QUERY,
        { accountId, portfolioId, activeOnly: false },
        "BrokerPriceAlerts",
        keyPair,
        currentToken,
        currentRefresh,
        userId,
        db,
        currentIdToken,
        currentSessionId,
      ),
      executeScalableGraphQL(
        BROKER_CRYPTO_PRICE_ALERTS_QUERY,
        { accountId, portfolioId },
        "BrokerCryptoPriceAlerts",
        keyPair,
        currentToken,
        undefined,
        userId,
        db,
        currentIdToken,
        currentSessionId,
      ).catch(() => null),
    ]);
    currentToken = secRes.currentAccessToken;
    currentRefresh = secRes.currentRefreshToken;
    currentIdToken = secRes.currentIdToken;
    currentSessionId = secRes.currentSessionId;
    if (!secRes.data?.account?.brokerPortfolio) throw new Error("Scalable GraphQL: avvisi assenti nella risposta.");
    priceAlerts = parsePriceAlertsFromBrokerData(secRes.data, cryptoRes?.data);
  } catch (err) {
    console.warn("Scalable Price Alerts query warning:", err);
    failedSections.add("priceAlerts");
  }

  // 6. Fetch Overnight Savings (tasso di interesse reale e giacenza), movimenti Overnight & Fixed-Term
  let overnight: {
    balance: number;
    interestRate?: number;
    accruedAmount?: number;
    estimatedNextPayoutAmount?: number;
    nextPayoutDate?: string;
    lifetimeAccruedAmount?: number;
    interestBearingAmount?: number;
  } | undefined;
  let fixedTermBalance: number | undefined;
  let fixedTermAccounts: FixedTermAccountSummary[] | undefined;
  try {
    const ovDisc = await executeScalableGraphQL(
      DISCOVER_OVERNIGHT_ACCOUNTS_QUERY,
      { accountId },
      "DiscoverOvernightAccounts",
      keyPair,
      currentToken,
      currentRefresh,
      userId,
      db,
      currentIdToken,
      currentSessionId,
    );
    currentToken = ovDisc.currentAccessToken;
    if (ovDisc.currentRefreshToken) currentRefresh = ovDisc.currentRefreshToken;
    if (ovDisc.currentIdToken) currentIdToken = ovDisc.currentIdToken;
    if (ovDisc.currentSessionId) currentSessionId = ovDisc.currentSessionId;
    if (!ovDisc.data?.account) throw new Error("Scalable GraphQL: conti Overnight assenti nella risposta.");
    const activeAccounts = (ovDisc.data.account.savingsAccounts || []).filter(
      (a) =>
        a.id &&
        a.__typename === "OvernightSavingsAccount" &&
        a.configuration === "SINGLE" &&
        String(a.state || "").toUpperCase() === "ACTIVE",
    );
    if (activeAccounts.length > 0) {
      let totalOv = 0;
      let accruedOv = 0;
      let estNextPayoutOv = 0;
      let lifetimeAccruedOv = 0;
      let bearingOv = 0;
      let hasBearing = false;
      let nextPayoutIso: string | undefined;
      let ratePct: number | undefined;
      const existingCashEventIds = new Set(cashEvents.map((e) => e.id));
      for (const acc of activeAccounts) {
        const sumRes = await executeScalableGraphQL(
          OVERNIGHT_SUMMARY_QUERY,
          { accountId, savingsAccountId: acc.id! },
          "OvernightSummary",
          keyPair,
          currentToken,
          currentRefresh,
          userId,
          db,
          currentIdToken,
          currentSessionId,
        );
        currentToken = sumRes.currentAccessToken;
        if (sumRes.currentRefreshToken) currentRefresh = sumRes.currentRefreshToken;
        if (sumRes.currentIdToken) currentIdToken = sumRes.currentIdToken;
        if (sumRes.currentSessionId) currentSessionId = sumRes.currentSessionId;
        const sa = sumRes.data?.account?.savingsAccount;
        if (!sa) throw new Error("Scalable GraphQL: saldo Overnight assente nella risposta.");
        {
          totalOv += Number(sa.totalAmount || 0);
          accruedOv += Number(sa.interests?.currentAccruedAmount || 0);
          estNextPayoutOv += Number(sa.interests?.estimatedNextPayoutAmount || 0);
          lifetimeAccruedOv += Number(sa.interests?.depositAccruedLifetimeAmount || 0);
          if (sa.interests?.currentInterestBearingAmount !== undefined) {
            bearingOv += Number(sa.interests.currentInterestBearingAmount || 0);
            hasBearing = true;
          }
          const ep = Number(sa.interests?.nextPayoutDate?.epochSecond);
          if (!nextPayoutIso && Number.isFinite(ep) && ep > 0) {
            nextPayoutIso = new Date(ep * 1000).toISOString();
          }
          const rawRate = Number(sa.interests?.depositInterestRate);
          if (Number.isFinite(rawRate) && rawRate >= 0) {
            ratePct = rawRate <= 1 ? Math.round(rawRate * 10000) / 100 : Math.round(rawRate * 100) / 100;
          }
        }

        // Recupera gli ultimi movimenti del conto Overnight (accrediti interessi / versamenti)
        const ovTxRes = await executeScalableGraphQL(
          OVERNIGHT_TRANSACTIONS_QUERY,
          { accountId, savingsAccountId: acc.id!, input: { pageSize: 30 } },
          "OvernightTransactions",
          keyPair,
          currentToken,
          currentRefresh,
          userId,
          db,
          currentIdToken,
          currentSessionId,
        ).catch(() => null);
        if (!ovTxRes) {
          failedSections.add("cashEvents");
        } else {
          currentToken = ovTxRes.currentAccessToken;
          if (ovTxRes.currentRefreshToken) currentRefresh = ovTxRes.currentRefreshToken;
          if (ovTxRes.currentIdToken) currentIdToken = ovTxRes.currentIdToken;
          if (ovTxRes.currentSessionId) currentSessionId = ovTxRes.currentSessionId;
          const ovTxs = ovTxRes.data?.account?.savingsAccount?.moreTransactions?.transactions || [];
          for (const ot of ovTxs) {
            if (!ot.id || ot.isCancellation) continue;
            if (NON_EXECUTED_TX_STATUS.test(String(ot.status || ""))) continue;
            const amt = Number(ot.amount || 0);
            if (!Number.isFinite(amt) || amt === 0) continue;
            const id = `ov_${ot.id}`;
            if (existingCashEventIds.has(id)) continue;
            existingCashEventIds.add(id);
            cashEvents.push({
              id,
              type: String(ot.cashTransactionType || ot.type || "OVERNIGHT").toUpperCase(),
              amount: amt,
              currency: ot.currency || "EUR",
              date: ot.lastEventDateTime || new Date().toISOString(),
              ...(ot.description ? { description: ot.description } : {}),
              ...(ot.relatedIsin ? { relatedIsin: ot.relatedIsin } : {}),
            });
          }
        }
      }
      overnight = {
        balance: Math.round(totalOv * 100) / 100,
        interestRate: ratePct,
        accruedAmount: Math.round(accruedOv * 100) / 100,
        estimatedNextPayoutAmount: estNextPayoutOv > 0 ? Math.round(estNextPayoutOv * 100) / 100 : undefined,
        nextPayoutDate: nextPayoutIso,
        lifetimeAccruedAmount: lifetimeAccruedOv > 0 ? Math.round(lifetimeAccruedOv * 100) / 100 : undefined,
        interestBearingAmount: hasBearing ? Math.round(bearingOv * 100) / 100 : undefined,
      };
    }
  } catch (ovErr) {
    console.warn("Scalable Overnight query warning:", ovErr);
    failedSections.add("overnight");
    failedSections.add("cashEvents");
  }

  try {
    const ftRes = await executeScalableGraphQL(
      FIXED_TERM_LIST_QUERY,
      { accountId },
      "ListFixedTermAccounts",
      keyPair,
      currentToken,
      currentRefresh,
      userId,
      db,
      currentIdToken,
      currentSessionId,
    );
    currentToken = ftRes.currentAccessToken;
    if (ftRes.currentRefreshToken) currentRefresh = ftRes.currentRefreshToken;
    if (ftRes.currentIdToken) currentIdToken = ftRes.currentIdToken;
    if (ftRes.currentSessionId) currentSessionId = ftRes.currentSessionId;
    if (!ftRes.data?.account) throw new Error("Scalable GraphQL: depositi vincolati assenti nella risposta.");
    const activeFt = (ftRes.data.account.fixedTermSavingsAccounts || []).filter((f) =>
      f.configuration === "SINGLE" &&
      ["ACTIVE", "PENDING", "CANCELLATION_REQUESTED"].includes(String(f.state || "").toUpperCase()),
    );
    if (activeFt.length > 0) {
      fixedTermBalance = Math.round(
        activeFt.reduce((sum, f) => sum + Number(f.totalAmount || 0), 0) * 100,
      ) / 100;
      const detailsList: FixedTermAccountSummary[] = [];
      for (const ft of activeFt.slice(0, 10)) {
        if (!ft.id) continue;
        let detail: NonNullable<ScalableGraphQLResponseData["account"]>["fixedTermSavingsAccount"] | null = null;
        const detRes = await executeScalableGraphQL(
          FIXED_TERM_DETAILS_QUERY,
          { accountId, fixedTermAccountId: ft.id },
          "GetFixedTermAccount",
          keyPair,
          currentToken,
          currentRefresh,
          userId,
          db,
          currentIdToken,
          currentSessionId,
        ).catch(() => null);
        if (detRes) {
          currentToken = detRes.currentAccessToken;
          if (detRes.currentRefreshToken) currentRefresh = detRes.currentRefreshToken;
          if (detRes.currentIdToken) currentIdToken = detRes.currentIdToken;
          if (detRes.currentSessionId) currentSessionId = detRes.currentSessionId;
          detail = detRes.data?.account?.fixedTermSavingsAccount || null;
        }
        const normRate = (r: unknown): number | undefined => {
          const n = Number(r);
          if (!Number.isFinite(n) || n < 0) return undefined;
          return n <= 1 ? Math.round(n * 10000) / 100 : Math.round(n * 100) / 100;
        };
        detailsList.push({
          id: ft.id,
          name: detail?.personalizations?.name || ft.personalizations?.name || undefined,
          state: String(detail?.state || ft.state || "ACTIVE"),
          fixedTerm: detail?.fixedTerm || ft.fixedTerm || undefined,
          interestRate: normRate(detail?.interestRate ?? ft.interestRate),
          effectiveInterestRate: normRate(detail?.effectiveInterestRate),
          totalAmount: Math.round(Number(detail?.totalAmount ?? ft.totalAmount ?? 0) * 100) / 100,
          currentAccruedAmount: detail?.currentAccruedAmount !== undefined ?
            Math.round(Number(detail.currentAccruedAmount) * 100) / 100 :
            undefined,
          estimatedPayoutAmount: detail?.estimatedPayoutAmount !== undefined ?
            Math.round(Number(detail.estimatedPayoutAmount) * 100) / 100 :
            undefined,
          autoRenewal: typeof detail?.autoRenewal === "boolean" ? detail.autoRenewal : undefined,
          startDate: detail?.startDate?.time || undefined,
          endDate: detail?.endDate?.time || ft.endDate?.time || undefined,
        });
      }
      if (detailsList.length > 0) fixedTermAccounts = detailsList;
    }
  } catch (ftErr) {
    console.warn("Scalable FixedTerm query warning:", ftErr);
    failedSections.add("fixedTerm");
  }

  // 6b. Fetch Watchlist, Native Portfolio Groups & Official Portfolio Performance Series
  let watchlist: ScalableWatchlistItemPayload[] = [];
  let portfolioGroups: ScalablePortfolioGroupPayload[] = [];
  let portfolioSeries: NonNullable<NonNullable<ScalableGraphQLResponseData["account"]>["brokerPortfolio"]>["timeseries"] = [];
  try {
    const [wlRes, pgRes, pcRes] = await Promise.all([
      executeScalableGraphQL(
        BROKER_WATCHLIST_QUERY,
        { accountId, portfolioId, includeYearToDate: true, quoteSource },
        "BrokerWatchlist",
        keyPair,
        currentToken,
        currentRefresh,
        userId,
        db,
        currentIdToken,
        currentSessionId,
      ).catch(() => null),
      executeScalableGraphQL(
        BROKER_PORTFOLIO_GROUPS_QUERY,
        { accountId, portfolioId },
        "BrokerPortfolioGroups",
        keyPair,
        currentToken,
        currentRefresh,
        userId,
        db,
        currentIdToken,
        currentSessionId,
      ).catch(() => null),
      executeScalableGraphQL(
        BROKER_PORTFOLIO_CHART_QUERY,
        { accountId, portfolioId },
        "BrokerPortfolioChart",
        keyPair,
        currentToken,
        currentRefresh,
        userId,
        db,
        currentIdToken,
        currentSessionId,
      ).catch(() => null),
    ]);
    if (wlRes) {
      currentToken = wlRes.currentAccessToken;
      if (wlRes.currentRefreshToken) currentRefresh = wlRes.currentRefreshToken;
      if (wlRes.currentIdToken) currentIdToken = wlRes.currentIdToken;
      if (wlRes.currentSessionId) currentSessionId = wlRes.currentSessionId;
    }
    if (wlRes?.data?.account?.brokerPortfolio) watchlist = parseWatchlistFromBrokerData(wlRes.data);
    else failedSections.add("watchlist");
    if (pgRes) {
      currentToken = pgRes.currentAccessToken;
      if (pgRes.currentRefreshToken) currentRefresh = pgRes.currentRefreshToken;
      if (pgRes.currentIdToken) currentIdToken = pgRes.currentIdToken;
      if (pgRes.currentSessionId) currentSessionId = pgRes.currentSessionId;
    }
    if (pgRes?.data?.account?.brokerPortfolio) portfolioGroups = parsePortfolioGroupsFromBrokerData(pgRes.data);
    else failedSections.add("portfolioGroups");
    if (pcRes) {
      currentToken = pcRes.currentAccessToken;
      if (pcRes.currentRefreshToken) currentRefresh = pcRes.currentRefreshToken;
      if (pcRes.currentIdToken) currentIdToken = pcRes.currentIdToken;
      if (pcRes.currentSessionId) currentSessionId = pcRes.currentSessionId;
      portfolioSeries = pcRes.data?.account?.brokerPortfolio?.timeseries || [];
      console.log(
        "[Scalable PortfolioChart] timeframes:",
        portfolioSeries.map((s) => s.timeframe || "?").join(",") || "none",
      );
    }
  } catch (extraErr) {
    console.warn("Scalable Watchlist/Groups query warning:", extraErr);
    failedSections.add("watchlist");
    failedSections.add("portfolioGroups");
  }

  // 6c. Portafogli Wealth e conti previdenza: chi non li ha riceve elenchi vuoti
  const session: ScalableSessionContext = {
    keyPair,
    accountId,
    portfolioId,
    accessToken: currentToken,
    refreshToken: currentRefresh,
    idToken: currentIdToken,
    sessionId: currentSessionId,
  };
  let wealthPortfolios: WealthPortfolioSummary[] = [];
  let retirementAccounts: RetirementAccountSummary[] = [];
  try {
    wealthPortfolios = await fetchWealthPortfolios(session, userId, db);
  } catch (err) {
    console.warn("Scalable Wealth query warning:", err);
    failedSections.add("wealth");
  }
  try {
    retirementAccounts = await fetchRetirementAccounts(session, userId, db);
  } catch (err) {
    console.warn("Scalable Retirement query warning:", err);
    failedSections.add("retirement");
  }

  // 7. Calculate Tax Report (con movimenti incompleti le minusvalenze sarebbero sbagliate)
  const taxReport = failedSections.has("transactions") ? null : calculateTaxReportFromTransactions(transactions);
  const cryptoIsins = Array.from(
    new Set(
      rawCryptoCoins
        .map((c) => (c.inventory?.isin || "").trim().toUpperCase())
        .filter((s) => SCALABLE_ISIN_PATTERN.test(s)),
    ),
  );

  return {
    transactions,
    cashEvents,
    savingsPlans,
    priceAlerts,
    watchlist,
    portfolioGroups,
    taxReport,
    failedSections: Array.from(failedSections),
    portfolioSeries,
    cryptoIsins,
    cashBalance,
    buyingPower: buyingPowerSummary,
    overnight,
    fixedTermBalance,
    fixedTermAccounts,
    wealthPortfolios,
    retirementAccounts,
    holdings,
    accountId,
    portfolioId,
    availablePortfolioIds,
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
    idToken: session.idToken,
    sessionId: session.sessionId,
  };
}

const SCALABLE_ISIN_PATTERN = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;

export interface ScalableSecurityQuote {
  isin: string;
  shortName: string;
  longName: string;
  regularMarketPrice: number;
  regularMarketChangePercent?: number;
  regularMarketChange?: number;
  /** Rendimento da inizio anno, in percentuale */
  ytdChangePercent?: number;
  /** true = Scalable segnala che il prezzo non è aggiornato */
  isOutdated?: boolean;
  currency: string;
  marketTime?: string;
}

export interface ScalableSessionContext {
  keyPair: ScalableKeyPair;
  accountId: string;
  portfolioId: string;
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  sessionId?: string;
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
async function runInSession(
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

async function fetchWealthPortfolios(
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

async function fetchRetirementAccounts(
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

// Se Scalable rifiuta la richiesta in blocco, per un po' si torna subito a quella per singolo titolo
const BATCH_QUOTES_RETRY_MS = 10 * 60 * 1000;
let batchQuotesDisabledUntil = 0;

/**
 * Recupera le quotazioni live da Scalable Capital (con performance giornaliera nativa)
 * per qualsiasi ISIN trattato sul broker.
 */
export async function fetchScalableSecurityQuotes(
  userId: string,
  db: Firestore,
  isins: string[],
  existingSession?: ScalableSessionContext,
): Promise<Record<string, ScalableSecurityQuote>> {
  const uniqueIsins = Array.from(
    new Set(
      isins
        .map((s) => s.trim().toUpperCase())
        .filter((s) => SCALABLE_ISIN_PATTERN.test(s)),
    ),
  ).slice(0, MAX_BATCH_QUOTE_ISINS);

  if (uniqueIsins.length === 0) return {};

  try {
    const session = existingSession ?? (await resolveScalableSessionContext(userId, db));
    if (!session) return {};
    const quoteSource = await readUserScalableQuoteSource(db, userId);
    const wantedSet = new Set(uniqueIsins);
    const out: Record<string, ScalableSecurityQuote> = {};

    const addQuote = async (
      isin: string,
      name: string | undefined,
      price: number,
      tick: BatchQuoteInstrument["quoteTick"],
      fallbackCurrency?: string,
    ) => {
      let { dailyChangePercent, dailyChange } = extractOneDayChange(tick?.performancesByTimeframe, price);
      if (dailyChangePercent === undefined) {
        const chartDaily = await fetchScalableOneDayFromChart(session, isin, price, userId, db);
        if (chartDaily) ({ dailyChangePercent, dailyChange } = chartDaily);
      }
      out[isin] = {
        isin,
        shortName: name || isin,
        longName: name || isin,
        regularMarketPrice: Math.round(price * 10000) / 10000,
        regularMarketChangePercent: dailyChangePercent,
        regularMarketChange: dailyChange,
        ytdChangePercent: yearToDatePercent(tick?.performancesByTimeframe),
        isOutdated: tick?.isOutdated === true,
        currency: (tick?.currency || fallbackCurrency || "EUR").toUpperCase(),
        marketTime: tick?.timestampUtc?.time,
      };
    };

    // 1. Una sola chiamata BrokerHoldings copre tutti i titoli in portafoglio senza race di token
    try {
      const data = await runInSession(
        session,
        BROKER_HOLDINGS_QUERY,
        {
          accountId: session.accountId,
          portfolioId: session.portfolioId,
          includeYearToDate: true,
          quoteSource,
        },
        "BrokerHoldings",
        userId,
        db,
      );
      for (const item of data?.account?.brokerPortfolio?.inventory?.items || []) {
        const isin = (item.isin || "").trim().toUpperCase();
        if (!isin || !wantedSet.has(isin)) continue;
        const qty = Number(item.inventory?.position?.filled || 0);
        const mid = Number(item.quoteTick?.midPrice || 0);
        const val = Number(item.portfolioIsinPerformance?.valuation || 0);
        const priceFromVal = qty > 0 && val > 0 ? val / qty : 0;
        const currentPrice = mid > 0 ? mid : priceFromVal;
        if (currentPrice <= 0) continue;
        await addQuote(isin, item.name, currentPrice, item.quoteTick, item.portfolioIsinPerformance?.currency);
      }
    } catch (holdingsErr) {
      console.warn("[Scalable BrokerHoldings quotes] Falling back to Quotes:", holdingsErr);
    }

    // 2. Gli altri ISIN (es. crypto ETP, watchlist, venduti) in un'unica richiesta
    const missing = () => uniqueIsins.filter((isin) => !out[isin]);
    if (missing().length > 0 && Date.now() >= batchQuotesDisabledUntil) {
      try {
        const data = await runInSession(
          session, BATCH_QUOTES_QUERY, { isins: missing(), quoteSource }, "Quotes", userId, db,
        );
        const items = data?.financialInstruments?.items;
        if (!Array.isArray(items)) throw new Error("Scalable GraphQL: quotazioni assenti nella risposta.");
        for (const item of items) {
          const isin = (item.isin || "").trim().toUpperCase();
          const price = Number(item.quoteTick?.midPrice || 0);
          if (!wantedSet.has(isin) || out[isin] || !(price > 0)) continue;
          await addQuote(isin, item.name, price, item.quoteTick);
        }
      } catch (batchErr) {
        batchQuotesDisabledUntil = Date.now() + BATCH_QUOTES_RETRY_MS;
        console.warn("[Scalable Quotes] Falling back to BrokerQuote:", batchErr);
      }
    }

    // 3. Quelli ancora senza prezzo, uno per uno
    for (const isin of missing()) {
      try {
        const data = await runInSession(
          session,
          BROKER_QUOTE_QUERY,
          {
            accountId: session.accountId,
            portfolioId: session.portfolioId,
            isin,
            includeYearToDate: true,
            quoteSource,
          },
          "BrokerQuote",
          userId,
          db,
        );
        const sec = data?.account?.brokerPortfolio?.security;
        const price = Number(sec?.quoteTick?.midPrice || 0);
        if (sec && price > 0) await addQuote((sec.isin || isin).toUpperCase(), sec.name, price, sec.quoteTick);
      } catch (qErr) {
        console.warn(`[Scalable BrokerQuote] ${isin} failed:`, qErr);
      }
    }
    return out;
  } catch (err) {
    console.warn("[Scalable BrokerQuote] Lookup skipped, falling back to Yahoo:", err);
    return {};
  }
}

/**
 * Cerca strumenti nel catalogo Scalable Capital per nome o ISIN (solo se l'account Scalable è connesso).
 */
export async function searchScalableSecurities(
  userId: string,
  db: Firestore,
  searchTerm: string,
): Promise<Array<{ isin: string; name: string; type: string }>> {
  const term = searchTerm.trim();
  if (!term) return [];
  try {
    const session = await resolveScalableSessionContext(userId, db);
    if (!session) return [];
    const res = await executeScalableGraphQL(
      BROKER_SECURITY_SEARCH_QUERY,
      {
        accountId: session.accountId,
        portfolioId: session.portfolioId,
        searchTerm: term,
        includeYearToDate: false,
        quoteSource: "CONSOLIDATED",
      },
      "BrokerSecuritySearch",
      session.keyPair,
      session.accessToken,
      session.refreshToken,
      userId,
      db,
      session.idToken,
      session.sessionId,
    );
    const items = res.data?.account?.brokerPortfolio?.simpleSecuritySearch?.items || [];
    return items
      .filter((item): item is { isin: string; name?: string; type?: string } => !!item?.isin && SCALABLE_ISIN_PATTERN.test(item.isin))
      .slice(0, 8)
      .map((item) => ({
        isin: item.isin.toUpperCase(),
        name: item.name || item.isin,
        type: item.type || "ETF",
      }));
  } catch (err) {
    console.warn("[Scalable SecuritySearch] Fallback to Yahoo only:", err);
    return [];
  }
}

export interface ScalableSeriesPoint {
  date: string;
  close: number;
}

export interface ScalableCandlePoint {
  time: string;
  endTime: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

export type ScalableCandlestickTimeFrame =
  | "INTRADAY"
  | "TWO_DAYS"
  | "ONE_WEEK"
  | "ONE_MONTH"
  | "THREE_MONTHS"
  | "SIX_MONTHS"
  | "YEAR_TO_DATE"
  | "ONE_YEAR"
  | "MAX";

const ALLOWED_CANDLE_TIMEFRAMES = new Set<ScalableCandlestickTimeFrame>([
  "INTRADAY",
  "TWO_DAYS",
  "ONE_WEEK",
  "ONE_MONTH",
  "THREE_MONTHS",
  "SIX_MONTHS",
  "YEAR_TO_DATE",
  "ONE_YEAR",
  "MAX",
]);

/**
 * Recupera candele OHLC native per un ISIN da Scalable (`candlesticksTimeSeries`).
 * Restituisce null se Scalable non è connesso o non espone dati per la coppia fonte/timeframe.
 */
export async function fetchScalableCandlesticks(
  userId: string,
  db: Firestore,
  isin: string,
  timeFrame: ScalableCandlestickTimeFrame,
  quoteSource: ScalableQuoteSource = "CONSOLIDATED",
  existingSession?: ScalableSessionContext,
): Promise<{
  currency: string;
  quoteSource: ScalableQuoteSource;
  candles: ScalableCandlePoint[];
} | null> {
  const normalizedIsin = isin.trim().toUpperCase();
  if (!SCALABLE_ISIN_PATTERN.test(normalizedIsin)) return null;
  if (!ALLOWED_CANDLE_TIMEFRAMES.has(timeFrame)) return null;
  const source: ScalableQuoteSource = ALLOWED_QUOTE_SOURCES.has(quoteSource) ? quoteSource : "CONSOLIDATED";

  try {
    const session = existingSession ?? (await resolveScalableSessionContext(userId, db));
    if (!session) return null;

    const candleRes = await executeScalableGraphQL(
      BROKER_CANDLESTICKS_QUERY,
      { isin: normalizedIsin, source, timeFrames: [timeFrame] },
      "BrokerCandlesticks",
      session.keyPair,
      session.accessToken,
      session.refreshToken,
      userId,
      db,
      session.idToken,
      session.sessionId,
    );
    const ts = candleRes.data?.candlesticksTimeSeries;
    if (!ts || !Array.isArray(ts.candlesticks)) return null;
    const series = ts.candlesticks.find((c) => c.timeFrame === timeFrame) || ts.candlesticks[0];
    if (!series || !Array.isArray(series.dataPoints)) return null;

    const candles: ScalableCandlePoint[] = [];
    for (const dp of series.dataPoints) {
      const open = Number(dp.open);
      const high = Number(dp.high);
      const low = Number(dp.low);
      const close = Number(dp.close);
      const time = dp.startTimestamp?.time || dp.endTimestamp?.time || "";
      const endTime = dp.endTimestamp?.time || dp.startTimestamp?.time || time;
      if (
        !time ||
        !Number.isFinite(open) || open <= 0 ||
        !Number.isFinite(high) || high <= 0 ||
        !Number.isFinite(low) || low <= 0 ||
        !Number.isFinite(close) || close <= 0
      ) {
        continue;
      }
      candles.push({
        time,
        endTime,
        open,
        high: Math.max(high, open, close),
        low: Math.min(low, open, close),
        close,
      });
    }
    candles.sort((a, b) => a.time.localeCompare(b.time));
    if (candles.length === 0) return null;
    return {
      currency: (ts.currency || "EUR").toUpperCase(),
      quoteSource: source,
      candles,
    };
  } catch (err) {
    console.warn(
      `[fetchScalableCandlesticks] ${normalizedIsin} (${timeFrame}/${source}) skipped:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

/**
 * Recupera la serie storica nativa per un ISIN da Scalable (`timeSeriesBySecurity`).
 * Restituisce null se Scalable non è connesso o non espone dati per il titolo.
 */
export async function fetchScalableIsinSeries(
  userId: string,
  db: Firestore,
  isin: string,
  fromDate: string,
  interval: "1d" | "1wk",
  existingSession?: ScalableSessionContext,
): Promise<{ currency: string | null; points: ScalableSeriesPoint[] } | null> {
  const normalizedIsin = isin.trim().toUpperCase();
  if (!SCALABLE_ISIN_PATTERN.test(normalizedIsin)) return null;
  try {
    const session = existingSession ?? (await resolveScalableSessionContext(userId, db));
    if (!session) return null;
    const timeFrame = interval === "1d" ? "ONE_YEAR" : "MAX";
    const res = await executeScalableGraphQL(
      BROKER_CHART_QUERY,
      { isin: normalizedIsin, timeFrames: [timeFrame], includeYearToDate: true },
      "BrokerChart",
      session.keyPair,
      session.accessToken,
      session.refreshToken,
      userId,
      db,
      session.idToken,
      session.sessionId,
    );
    const seriesList = res.data?.timeSeriesBySecurity || [];
    const matching = seriesList.find((s) => s.timeFrame === timeFrame) || seriesList[0];

    const byDate = new Map<string, number>();
    let resolvedCurrency = matching?.currency ? matching.currency.toUpperCase() : "EUR";
    if (matching) {
      const rawPoints = [
        ...(matching.dataPoints || []),
        ...(matching.closingReferencePoint ? [matching.closingReferencePoint] : []),
      ];
      for (const pt of rawPoints) {
        const price = Number(pt.midPrice);
        const time = pt.timestampUtc?.time;
        if (!Number.isFinite(price) || price <= 0 || !time) continue;
        const dateStr = time.slice(0, 10);
        if (dateStr >= fromDate) {
          byDate.set(dateStr, price);
        }
      }
    }

    // Fallback su candlesticksTimeSeries se timeSeriesBySecurity non ha restituito punti
    if (byDate.size === 0) {
      const candleRes = await executeScalableGraphQL(
        BROKER_CANDLESTICKS_QUERY,
        { isin: normalizedIsin, source: "CONSOLIDATED", timeFrames: [timeFrame] },
        "BrokerCandlesticks",
        session.keyPair,
        session.accessToken,
        session.refreshToken,
        userId,
        db,
        session.idToken,
        session.sessionId,
      ).catch(() => null);
      const ts = candleRes?.data?.candlesticksTimeSeries;
      if (ts?.currency) resolvedCurrency = ts.currency.toUpperCase();
      const candleSeries = ts?.candlesticks?.find((c) => c.timeFrame === timeFrame) || ts?.candlesticks?.[0];
      for (const dp of candleSeries?.dataPoints || []) {
        const close = Number(dp.close);
        const time = dp.endTimestamp?.time || dp.startTimestamp?.time;
        if (!Number.isFinite(close) || close <= 0 || !time) continue;
        const dateStr = time.slice(0, 10);
        if (dateStr >= fromDate) {
          byDate.set(dateStr, close);
        }
      }
    }

    const points = Array.from(byDate.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, close]) => ({ date, close }));
    if (points.length === 0) return null;
    return {
      currency: resolvedCurrency,
      points,
    };
  } catch (err) {
    console.warn(`[fetchScalableIsinSeries] ${normalizedIsin} fallback to Yahoo:`, err instanceof Error ? err.message : String(err));
    return null;
  }
}

/**
 * Recupera la serie storica nativa di un ISIN da Scalable (`timeSeriesBySecurity`).
 */
export const getScalableChart = onCall(
  async (
    request: CallableRequest<{
      isin?: string;
      timeFrames?: string[];
      portfolio?: boolean;
    }>,
  ) => {
    const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
    const db = getFirestore();
    await enforceRateLimit(db, userId, "getScalableChart", { windowMs: 60_000, maxInWindow: 30 });
    const session = await resolveScalableSessionContext(userId, db);
    if (!session) {
      return { series: null, portfolioSeries: null };
    }

    if (request.data?.portfolio) {
      try {
        const res = await executeScalableGraphQL(
          BROKER_PORTFOLIO_CHART_QUERY,
          { accountId: session.accountId, portfolioId: session.portfolioId },
          "BrokerPortfolioChart",
          session.keyPair,
          session.accessToken,
          session.refreshToken,
          userId,
          db,
          session.idToken,
          session.sessionId,
        );
        const portfolioSeries = res.data?.account?.brokerPortfolio?.timeseries || [];
        if (portfolioSeries.length > 0) {
          await db.doc(`portfolios/${userId}/settings/scalable_portfolio_chart`).set(
            {
              portfolioId: session.portfolioId,
              series: portfolioSeries,
              updatedAt: new Date().toISOString(),
            },
            { merge: true },
          ).catch(() => {});
        }
        return { portfolioSeries };
      } catch (err) {
        console.warn("[getScalableChart] Portfolio chart failed:", err);
        return { portfolioSeries: null };
      }
    }

    const isin = (request.data?.isin || "").trim().toUpperCase();
    if (!SCALABLE_ISIN_PATTERN.test(isin)) {
      return { series: null };
    }
    const allowedTimeframes = new Set([
      "ONE_DAY",
      "ONE_WEEK",
      "ONE_MONTH",
      "THREE_MONTHS",
      "SIX_MONTHS",
      "YEAR_TO_DATE",
      "ONE_YEAR",
      "MAX",
    ]);
    const requestedFrames = (request.data?.timeFrames || ["ONE_YEAR"])
      .filter((tf) => allowedTimeframes.has(tf));
    const timeFrames = requestedFrames.length > 0 ? requestedFrames : ["ONE_YEAR"];

    try {
      const res = await executeScalableGraphQL(
        BROKER_CHART_QUERY,
        { isin, timeFrames, includeYearToDate: true },
        "BrokerChart",
        session.keyPair,
        session.accessToken,
        session.refreshToken,
        userId,
        db,
        session.idToken,
        session.sessionId,
      );
      return { series: res.data?.timeSeriesBySecurity || [] };
    } catch (err) {
      console.warn(`[getScalableChart] Failed for ${isin}:`, err);
      return { series: null };
    }
  },
);

/**
 * Creates and connects an MCP Client to Scalable Capital using StreamableHTTP or SSE (Legacy fallback).
 */
async function createMcpClient(serverUrl: string, apiToken: string): Promise<Client> {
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
 * Callable Function to test connection to Scalable Capital MCP server or direct DPoP GraphQL.
 */
export const testScalableMcp = onCall(async (request: CallableRequest<TestConnectionData>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato per testare la connessione.");
  const db = getFirestore();
  await enforceRateLimit(db, userId, "testScalableMcp", { windowMs: 60_000, maxInWindow: 10 });

  const { serverUrl, apiToken } = request.data || {};
  const cleanToken = (apiToken || "").trim();

  if (isDemoToken(cleanToken)) {
    if (!isEmulatorEnv()) {
      throw new HttpsError("invalid-argument", "La modalità demo è disponibile solo in sviluppo.");
    }
    await writeScalableConfig(db, userId, {
      enabled: true,
      apiToken: cleanToken,
      serverUrl: DEFAULT_SCALABLE_MCP_URL,
      status: "connected",
      lastTestedAt: new Date().toISOString(),
      errorMessage: FieldValue.delete(),
    });
    return {
      success: true,
      mode: "sandbox",
      message: "Connessione stabilita con successo in modalità Sandbox/Demo!",
      tools: [
        "broker_overview",
        "get_holdings",
        "get_transactions",
        "get_cash_balance",
        "get_savings_plans",
        "get_price_alerts",
      ],
      serverInfo: {
        name: "Scalable Capital Agentic Investing (Demo/Sandbox)",
        version: "1.0.0",
      },
    };
  }

  const configSnap = await readScalableConfig(db, userId);
  const config = configSnap.data();

  if (config?.dpopPrivateKey && config?.dpopPublicKeyJwk) {
    const keyPair: ScalableKeyPair = {
      privateKey: config.dpopPrivateKey as string,
      publicJwk: config.dpopPublicKeyJwk as { kty: string; crv: string; x: string; y: string },
    };
    const currentToken = cleanToken || (config.apiToken as string);
    try {
      const { accountId, portfolioId } = await resolveScalableIds(
        keyPair,
        currentToken,
        config.refreshToken as string | undefined,
        userId,
        db,
        config.idToken as string | undefined,
        config.sessionId as string | undefined,
        config.selectedPortfolioId as string | undefined,
      );

      return {
        success: true,
        mode: "live",
        message: `Connessione stabilita con successo a Scalable Capital! Account: ${accountId}, Portafoglio: ${portfolioId}`,
        tools: [
          "broker_overview",
          "get_holdings",
          "get_transactions",
          "get_cash_balance",
          "get_savings_plans",
          "get_price_alerts",
        ],
        serverInfo: {
          name: "Scalable Capital Broker Direct (DPoP GraphQL)",
          version: "2.0.0",
        },
      };
    } catch (graphErr: unknown) {
      const gErr = graphErr as ScalableRefreshError;
      console.error("Scalable DPoP GraphQL test error:", gErr);
      const isExplicitInvalidGrant =
        gErr?.isInvalidGrant === true ||
        gErr?.oauthError === "invalid_grant" ||
        gErr?.message?.toLowerCase().includes("invalid_grant");
      if (isExplicitInvalidGrant) {
        await markScalableExpiredIfTokenUnchanged(db, userId, config.refreshToken as string | undefined);
        throw new HttpsError(
          "unauthenticated",
          "Sessione Scalable Capital scaduta o revocata. Clicca su 'Disconnetti' e riconnetti il conto per aggiornare l'autorizzazione.",
        );
      }
      throw new HttpsError(
        "unavailable",
        sanitizeErrorForClient(gErr, "Errore di connessione con Scalable Capital."),
      );
    }
  }

  if (!isLegacyMcpEnabled()) {
    throw new HttpsError(
      "failed-precondition",
      "Usa il collegamento ufficiale con codice di verifica Scalable ('Collega').",
    );
  }

  const mcpToken = cleanToken || (typeof config?.apiToken === "string" ? config.apiToken : "");
  if (!mcpToken) {
    throw new HttpsError("invalid-argument", "Il token di autorizzazione è obbligatorio.");
  }

  const cleanUrl = (serverUrl || DEFAULT_SCALABLE_MCP_URL).trim();
  let client: Client | null = null;
  try {
    client = await createMcpClient(cleanUrl, mcpToken);
    const toolsResult = await client.listTools();

    await writeScalableConfig(db, userId, {
      enabled: true,
      apiToken: mcpToken,
      serverUrl: cleanUrl,
      status: "connected",
      lastTestedAt: new Date().toISOString(),
      errorMessage: FieldValue.delete(),
    });

    return {
      success: true,
      mode: "live",
      message: "Connessione stabilita con successo al server Scalable Capital MCP!",
      tools: toolsResult.tools.map((t) => t.name),
      serverInfo: client.getServerVersion() || { name: "Scalable Capital MCP Server" },
    };
  } catch (error: unknown) {
    const err = error as Error;
    console.error("Scalable MCP test error:", err);
    throw new HttpsError(
      "unavailable",
      `Impossibile connettersi a Scalable Capital MCP: ${err.message || "Errore di comunicazione"}`,
    );
  } finally {
    if (client) {
      try {
        await client.close();
      } catch (e) {
        console.warn("Error closing client:", e);
      }
    }
  }
});

/**
 * Generates realistic demo transactions for Scalable Capital sandbox mode.
 */
function getDemoScalableTransactions(): ScalableTransactionPayload[] {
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

export interface ScalableSavingsPlanPayload {
  id: string;
  symbol: string;
  name: string;
  amount: number;
  frequency: "monthly" | "bimonthly" | "quarterly" | "semiannually" | "annually";
  dayOfMonth: number;
  nextExecutionDate: string;
  status: "ACTIVE" | "PAUSED" | "INACTIVE";
  targetAllocationPercent?: number;
}

function getDemoScalableSavingsPlans(): ScalableSavingsPlanPayload[] {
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

export interface ScalablePriceAlertPayload {
  id: string;
  symbol: string;
  name: string;
  targetPrice: number;
  direction: "ABOVE" | "BELOW";
  currentPriceAtCreation?: number;
  status: "ACTIVE" | "TRIGGERED" | "DISABLED";
  createdAt?: string;
  triggeredAt?: string;
  note?: string;
}

function getDemoScalablePriceAlerts(): ScalablePriceAlertPayload[] {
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

export interface TaxLossBucketPayload {
  yearCreated: number;
  yearExpires: number;
  initialAmount: number;
  remainingAmount: number;
  compensatedAmount: number;
  isExpiringThisYear: boolean;
  status: "ACTIVE" | "EXPIRED" | "COMPENSATED";
}

export interface RealizedTradePayload {
  id: string;
  symbol: string;
  name: string;
  date: string;
  quantity: number;
  salePrice: number;
  costBasis: number;
  realizedGainOrLoss: number;
  isLoss: boolean;
  category?: string;
}

export interface ScalableTaxReportPayload {
  totalActiveLosses: number;
  potentialTaxSavings: number;
  lossesExpiringThisYear: number;
  realizedGainsCurrentYear: number;
  realizedLossesCurrentYear: number;
  netRealizedCurrentYear: number;
  buckets: TaxLossBucketPayload[];
  realizedTrades: RealizedTradePayload[];
  lastCalculatedAt: string;
  source: "mcp" | "calculated" | "hybrid";
}

function getDemoScalableTaxReport(): ScalableTaxReportPayload {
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

/**
 * Callable Function to synchronize Scalable Capital transactions & positions into Firestore.
 */
// Stessa durata del lock di sincronizzazione
export const syncScalablePortfolio = onCall({ timeoutSeconds: 90 }, async (request: CallableRequest<SyncPortfolioData>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato per sincronizzare il portafoglio.");
  const targetGroup = request.data?.targetGroup || "Scalable";

  const db = getFirestore();
  const configDocRef = scalablePublicConfigRef(db, userId);
  const configSnap = await readScalableConfig(db, userId);

  if (!configSnap.exists) {
    throw new HttpsError("failed-precondition", "Integrazione Scalable Capital non configurata.");
  }

  const config = configSnap.data();
  if (!config || !config.apiToken) {
    throw new HttpsError("failed-precondition", "Token di accesso Scalable non presente.");
  }

  const apiToken = config.apiToken as string;
  const serverUrl = (config.serverUrl as string) || DEFAULT_SCALABLE_MCP_URL;
  const isDemo = isDemoToken(apiToken);
  if (isDemo && !isEmulatorEnv()) {
    throw new HttpsError("failed-precondition", "La modalità demo è disponibile solo in sviluppo.");
  }
  const isDpop = Boolean(!isDemo && config.dpopPrivateKey && config.dpopPublicKeyJwk);

  await enforceRateLimit(db, userId, "syncScalablePortfolio", { minIntervalMs: 3000 });
  await acquireSyncLock(db, userId);

  try {
    const requestedPortfolioId = request.data?.portfolioId || (config.selectedPortfolioId as string | undefined);
    let fetchedTransactions: ScalableTransactionPayload[] = [];
    let fetchedCashEvents: ScalableCashEventPayload[] = [];
    const heldIsins: string[] = [];
    let fetchedSavingsPlans: ScalableSavingsPlanPayload[] = [];
    let fetchedPriceAlerts: ScalablePriceAlertPayload[] = [];
    let fetchedWatchlist: ScalableWatchlistItemPayload[] = [];
    let fetchedPortfolioGroups: ScalablePortfolioGroupPayload[] = [];
    let fetchedTaxReport: ScalableTaxReportPayload | null = null;
    let fetchedPortfolioSeries: NonNullable<NonNullable<ScalableGraphQLResponseData["account"]>["brokerPortfolio"]>["timeseries"] = [];
    let fetchedCryptoIsins: string[] = [];
    let failedSections = new Set<ScalableSyncSection>();
    let wealthPortfolios: WealthPortfolioSummary[] = [];
    let retirementAccounts: RetirementAccountSummary[] = [];

    let cashBalance = 0;
    let resolvedPortfolioId: string | undefined;
    let availablePortfolioIds: string[] | undefined;
    let overnightInfo: {
      balance: number;
      interestRate?: number;
      accruedAmount?: number;
      estimatedNextPayoutAmount?: number;
      nextPayoutDate?: string;
      lifetimeAccruedAmount?: number;
      interestBearingAmount?: number;
    } | undefined;
    let fixedTermBalance: number | undefined;
    let fixedTermAccounts: FixedTermAccountSummary[] | undefined;
    let buyingPowerInfo: {
      cashAvailableToInvest?: number;
      pendingBuyOrdersAmount?: number;
      pendingSavingsPlanAmount?: number;
      estimatedTaxes?: number;
      loaned?: number;
    } | undefined;

    const scalableQuotesMap: Record<string, {
    symbol: string;
    shortName: string;
    longName: string;
    regularMarketPrice: number;
    regularMarketChangePercent?: number;
    regularMarketChange?: number;
    hasDailyChange?: boolean;
    ytdChangePercent: number | null;
    isOutdated: boolean;
    marketTime?: string;
    currency: string;
    valuation: number;
    updatedAt: string;
  }> = {};

    let scalableSessionContext: ScalableSessionContext | undefined;

    if (isDemo) {
      fetchedTransactions = getDemoScalableTransactions();
      cashBalance = 1450.50;
      fetchedSavingsPlans = getDemoScalableSavingsPlans();
      fetchedPriceAlerts = getDemoScalablePriceAlerts();
      fetchedTaxReport = getDemoScalableTaxReport();
    } else if (config.dpopPrivateKey && config.dpopPublicKeyJwk) {
      const keyPair: ScalableKeyPair = {
        privateKey: config.dpopPrivateKey as string,
        publicJwk: config.dpopPublicKeyJwk as { kty: string; crv: string; x: string; y: string },
      };
      try {
        const graphResult = await fetchScalablePortfolioViaGraphQL(
          keyPair,
          apiToken,
        config.refreshToken as string | undefined,
        userId,
        db,
        config.idToken as string | undefined,
        config.sessionId as string | undefined,
        requestedPortfolioId,
        );
        fetchedTransactions = graphResult.transactions;
        fetchedCashEvents = graphResult.cashEvents;
        fetchedSavingsPlans = graphResult.savingsPlans;
        fetchedPriceAlerts = graphResult.priceAlerts;
        fetchedWatchlist = graphResult.watchlist;
        fetchedPortfolioGroups = graphResult.portfolioGroups;
        fetchedTaxReport = graphResult.taxReport;
        fetchedPortfolioSeries = graphResult.portfolioSeries || [];
        fetchedCryptoIsins = graphResult.cryptoIsins || [];
        failedSections = new Set(graphResult.failedSections);
        wealthPortfolios = graphResult.wealthPortfolios;
        retirementAccounts = graphResult.retirementAccounts;
        cashBalance = graphResult.cashBalance;
        resolvedPortfolioId = graphResult.portfolioId;
        availablePortfolioIds = graphResult.availablePortfolioIds;
        overnightInfo = graphResult.overnight;
        fixedTermBalance = graphResult.fixedTermBalance;
        fixedTermAccounts = graphResult.fixedTermAccounts;
        buyingPowerInfo = graphResult.buyingPower;
        scalableSessionContext = {
          keyPair,
          accountId: graphResult.accountId,
          portfolioId: graphResult.portfolioId,
          accessToken: graphResult.accessToken,
          refreshToken: graphResult.refreshToken,
          idToken: graphResult.idToken,
          sessionId: graphResult.sessionId,
        };

        const nowIso = new Date().toISOString();
        const assetsWriter = new ChunkedBatchWriter(db);
        for (const h of graphResult.holdings) {
          if (h.isin) {
            const assetRef = db.doc(`portfolios/${userId}/assets/${h.isin}`);
            heldIsins.push(h.isin);
            const existingAsset = (await assetRef.get()).data();
            const derivedClass = deriveAssetClass(h.instrumentType, h.name);
            await assetsWriter.set(
              assetRef,
              {
                symbol: h.isin,
                name: h.name,
                scalableInstrumentType: h.instrumentType,
                scalableAssetClass: derivedClass,
                ...scalableCategoryUpdate(existingAsset, derivedClass),
                currentPrice: h.currentPrice,
                regularMarketPrice: h.currentPrice,
                averagePrice: h.averagePrice,
                valuation: h.valuation,
                quantity: h.quantity,
                currency: h.currency || "EUR",
                source: "scalable",
                lastSyncedAt: nowIso,
              },
              { merge: true },
            );

            if (h.currentPrice > 0) {
              scalableQuotesMap[h.isin] = {
                symbol: h.isin,
                shortName: h.name,
                longName: h.name,
                regularMarketPrice: h.currentPrice,
                hasDailyChange: h.dailyChangePercent !== undefined,
                ...(h.dailyChangePercent !== undefined ? { regularMarketChangePercent: h.dailyChangePercent } : {}),
                ...(h.dailyChange !== undefined ? { regularMarketChange: h.dailyChange } : {}),
                // Sempre presenti: il documento si aggiorna per unione e un valore vecchio resterebbe
                ytdChangePercent: h.ytdChangePercent ?? null,
                isOutdated: h.isOutdated === true,
                ...(h.marketTime ? { marketTime: h.marketTime } : {}),
                currency: h.currency || "EUR",
                valuation: h.valuation,
                updatedAt: nowIso,
              };
            }
          }
        }
        await assetsWriter.commit();
      } catch (gErr: unknown) {
        const err = gErr as ScalableRefreshError;
        console.error("Scalable DPoP GraphQL sync error:", err);
        const isExplicitInvalidGrant =
        err?.isInvalidGrant === true ||
        err?.oauthError === "invalid_grant" ||
        err?.message?.toLowerCase().includes("invalid_grant");
        if (isExplicitInvalidGrant) {
          await markScalableExpiredIfTokenUnchanged(db, userId, config.refreshToken as string | undefined);
          throw new HttpsError(
            "unauthenticated",
            "Sessione Scalable Capital scaduta o revocata. Clicca su 'Disconnetti' e riconnetti il conto per aggiornare l'autorizzazione.",
          );
        }
        throw new HttpsError(
          "unavailable",
          sanitizeErrorForClient(err, "Errore durante la sincronizzazione con Scalable."),
        );
      }
    } else {
      if (!isLegacyMcpEnabled()) {
        throw new HttpsError(
          "failed-precondition",
          "La sessione non usa il flusso ufficiale DPoP. Scollega e ricollega il conto Scalable.",
        );
      }
      let client: Client | null = null;
      try {
        client = await createMcpClient(serverUrl, apiToken);
        const toolsResult = await client.listTools();
        const toolNames = toolsResult.tools.map((t) => t.name);

        if (toolNames.includes("get_transactions") || toolNames.includes("transactions")) {
          const toolName = toolNames.includes("get_transactions") ? "get_transactions" : "transactions";
          const txResult = await client.callTool({ name: toolName, arguments: {} });
          const content = Array.isArray(txResult.content) ? txResult.content : [];
          if (content.length > 0) {
            const firstContent = content[0] as { type: string; text?: string };
            if (firstContent.type === "text" && firstContent.text) {
              try {
                const parsed = JSON.parse(firstContent.text);
                const list = Array.isArray(parsed) ? parsed : (parsed.transactions || parsed.data || []);
                fetchedTransactions = list.map((item: Record<string, unknown>, index: number) => ({
                  id: (item.id || item.orderId || `sc_tx_${index}`) as string,
                  symbol: (item.symbol || item.ticker || item.isin || "UNKNOWN") as string,
                  name: (item.name || item.title || item.symbol || "Asset Scalable") as string,
                  quantity: Number(item.quantity || item.shares || 0),
                  price: Number(item.price || item.purchasePrice || item.executionPrice || 0),
                  date: (item.date || item.timestamp || new Date().toISOString()) as string,
                  type: String(item.type || item.side || "BUY").toUpperCase() === "SELL" ? "SELL" : "BUY",
                  fee: Number(item.fee || 0),
                  category: (item.category as string) || "Azioni",
                }));
              } catch (pErr) {
                console.warn("Could not parse MCP transactions JSON:", pErr);
              }
            }
          }
        }

        if (toolNames.includes("get_cash_balance") || toolNames.includes("broker_overview")) {
          const cashTool = toolNames.includes("get_cash_balance") ? "get_cash_balance" : "broker_overview";
          const cashRes = await client.callTool({ name: cashTool, arguments: {} });
          const cashContent = Array.isArray(cashRes.content) ? cashRes.content : [];
          if (cashContent.length > 0) {
            const first = cashContent[0] as { type: string; text?: string };
            if (first.type === "text" && first.text) {
              try {
                const parsed = JSON.parse(first.text);
                cashBalance = Number(parsed.cashBalance || parsed.cash || parsed.availableCash || 0);
              } catch (cErr) {
                console.warn("Could not parse MCP cash balance:", cErr);
              }
            }
          }
        }

        if (toolNames.includes("get_savings_plans") || toolNames.includes("savings_plans")) {
          const spTool = toolNames.includes("get_savings_plans") ? "get_savings_plans" : "savings_plans";
          const spRes = await client.callTool({ name: spTool, arguments: {} });
          const spContent = Array.isArray(spRes.content) ? spRes.content : [];
          if (spContent.length > 0) {
            const first = spContent[0] as { type: string; text?: string };
            if (first.type === "text" && first.text) {
              try {
                const parsed = JSON.parse(first.text);
                const list = Array.isArray(parsed) ? parsed : (parsed.savingsPlans || parsed.plans || parsed.data || []);
                fetchedSavingsPlans = list.map((item: Record<string, unknown>, index: number) => ({
                  id: (item.id || item.planId || `sc_sp_${index}`) as string,
                  symbol: (item.symbol || item.ticker || item.isin || "UNKNOWN") as string,
                  name: (item.name || item.title || item.symbol || "Piano Scalable") as string,
                  amount: Number(item.amount || item.periodicAmount || 0),
                  frequency: "monthly",
                  dayOfMonth: Number(item.dayOfMonth || 2),
                  nextExecutionDate: (item.nextExecutionDate || item.nextDate || "") as string,
                  status: String(item.status || "ACTIVE").toUpperCase() === "PAUSED" ? "PAUSED" : "ACTIVE",
                  targetAllocationPercent: item.targetAllocationPercent ? Number(item.targetAllocationPercent) : undefined,
                }));
              } catch (spErr) {
                console.warn("Could not parse MCP savings plans:", spErr);
              }
            }
          }
        }

        if (toolNames.includes("get_price_alerts") || toolNames.includes("price_alerts") || toolNames.includes("get_alerts")) {
          const alertTool = toolNames.includes("get_price_alerts") ? "get_price_alerts" : (toolNames.includes("price_alerts") ? "price_alerts" : "get_alerts");
          const alertRes = await client.callTool({ name: alertTool, arguments: {} });
          const alertContent = Array.isArray(alertRes.content) ? alertRes.content : [];
          if (alertContent.length > 0) {
            const first = alertContent[0] as { type: string; text?: string };
            if (first.type === "text" && first.text) {
              try {
                const parsed = JSON.parse(first.text);
                const list = Array.isArray(parsed) ? parsed : (parsed.priceAlerts || parsed.alerts || parsed.data || []);
                fetchedPriceAlerts = list.map((item: Record<string, unknown>, index: number) => ({
                  id: (item.id || item.alertId || `sc_alert_${index}`) as string,
                  symbol: (item.symbol || item.ticker || item.isin || "UNKNOWN") as string,
                  name: (item.name || item.title || item.symbol || "Alert Scalable") as string,
                  targetPrice: Number(item.targetPrice || item.price || item.threshold || 0),
                  direction: String(item.direction || item.condition || "BELOW").toUpperCase().includes("ABOVE") ? "ABOVE" : "BELOW",
                  currentPriceAtCreation: item.currentPriceAtCreation ? Number(item.currentPriceAtCreation) : undefined,
                  status: String(item.status || "ACTIVE").toUpperCase() === "TRIGGERED" ? "TRIGGERED" : "ACTIVE",
                  createdAt: (item.createdAt || item.date || new Date().toISOString()) as string,
                  triggeredAt: item.triggeredAt ? (item.triggeredAt as string) : undefined,
                  note: item.note ? (item.note as string) : undefined,
                }));
              } catch (aErr) {
                console.warn("Could not parse MCP price alerts:", aErr);
              }
            }
          }
        }

        if (
          toolNames.includes("get_tax_losses") ||
        toolNames.includes("get_tax_overview") ||
        toolNames.includes("get_tax_report") ||
        toolNames.includes("tax_losses")
        ) {
          const taxTool = toolNames.find((n) =>
            ["get_tax_losses", "get_tax_overview", "get_tax_report", "tax_losses"].includes(n),
          )!;
          const taxRes = await client.callTool({ name: taxTool, arguments: {} });
          const taxContent = Array.isArray(taxRes.content) ? taxRes.content : [];
          if (taxContent.length > 0) {
            const first = taxContent[0] as { type: string; text?: string };
            if (first.type === "text" && first.text) {
              try {
                const parsed = JSON.parse(first.text);
                const totalActiveLosses = Number(
                  parsed.totalActiveLosses || parsed.totalLosses || parsed.minusvalenze || 0,
                );
                const potentialTaxSavings = Number(
                  parsed.potentialTaxSavings || Math.round(totalActiveLosses * 0.26 * 100) / 100,
                );
                const buckets = Array.isArray(parsed.buckets) ? parsed.buckets : [];
                const realizedTrades = Array.isArray(parsed.realizedTrades) ? parsed.realizedTrades : [];
                fetchedTaxReport = {
                  totalActiveLosses,
                  potentialTaxSavings,
                  lossesExpiringThisYear: Number(parsed.lossesExpiringThisYear || 0),
                  realizedGainsCurrentYear: Number(parsed.realizedGainsCurrentYear || 0),
                  realizedLossesCurrentYear: Number(parsed.realizedLossesCurrentYear || 0),
                  netRealizedCurrentYear: Number(parsed.netRealizedCurrentYear || 0),
                  buckets,
                  realizedTrades,
                  lastCalculatedAt: new Date().toISOString(),
                  source: "mcp",
                };
              } catch (tErr) {
                console.warn("Could not parse MCP tax report:", tErr);
              }
            }
          }
        }
      } catch (err: unknown) {
        const e = err as Error;
        console.error("Scalable sync error:", e);
        let errMsg = e.message;
        if (
          errMsg.includes("Missing or invalid credentials") ||
        errMsg.includes("UNAUTHENTICATED") ||
        errMsg.includes("Token refresh fallito") ||
        errMsg.includes("invalid_grant")
        ) {
          errMsg = "Sessione Scalable Capital scaduta. Tocca 'Disconnetti' e riconnetti il conto per aggiornare l'autorizzazione.";
        }
        throw new HttpsError("unavailable", `Errore durante la sincronizzazione con Scalable: ${errMsg}`);
      } finally {
        if (client) {
          try {
            await client.close();
          } catch (e) {
            console.warn("Error closing client:", e);
          }
        }
      }
    }

    // 2. Reconcile transactions into Firestore with Smart Matching & Deduplication (chunked batches)
    const txCollectionRef = db.collection(`portfolios/${userId}/transactions`);
    const allTxSnap = await txCollectionRef.get();

  interface ExistingTxItem {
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
    isin?: string;
    currency?: string;
    fee?: number;
    taxes?: number;
    detailsSynced?: boolean;
  }

  const existingDocs: ExistingTxItem[] = allTxSnap.docs.map((d) => ({
    id: d.id,
    ...(d.data() as Omit<ExistingTxItem, "id">),
  }));

  const assetsSnap = await db.collection(`portfolios/${userId}/assets`).get();
  const existingAssets = new Map<string, FirebaseFirestore.DocumentData>(assetsSnap.docs.map((d) => [d.id, d.data()]));
  const holdingSymbols = new Set(heldIsins);

  const matchedDocIds = new Set<string>();
  const batch = new ChunkedBatchWriter(db);
  let importedCount = 0;
  let updatedCount = 0;
  let deduplicatedCount = 0;
  const nowSyncIso = new Date().toISOString();

  const syncNativeGroups = config.syncPortfolioGroups === true && fetchedPortfolioGroups.length > 0;
  const isinToNativeGroups = new Map<string, string[]>();
  if (syncNativeGroups) {
    for (const grp of fetchedPortfolioGroups) {
      for (const isin of grp.isins) {
        const list = isinToNativeGroups.get(isin) || [];
        if (!list.includes(grp.name)) list.push(grp.name);
        isinToNativeGroups.set(isin, list);
      }
    }
  }

  for (const item of fetchedTransactions) {
    if (item.quantity <= 0 || item.price <= 0) continue;

    const scalableDeterministicId = `scalable_${item.id}`;

    let matchedDoc = existingDocs.find(
      (d) =>
        !matchedDocIds.has(d.id) &&
        (d.externalId === item.id || d.id === scalableDeterministicId),
    );

    if (!matchedDoc) {
      const itemDateStr = item.date ? item.date.slice(0, 10) : "";
      const itemTime = item.date ? new Date(item.date).getTime() : 0;

      matchedDoc = existingDocs.find((d) => {
        if (matchedDocIds.has(d.id)) return false;
        if (d.id.startsWith("scalable_") && d.id !== scalableDeterministicId) return false;

        const dType = (d.type || "BUY").toUpperCase();
        if (dType !== item.type) return false;

        const dQty = Number(d.quantity || 0);
        if (Math.abs(dQty - item.quantity) > 0.0001) return false;

        const dDateStr = d.date ? d.date.slice(0, 10) : "";
        const dTime = d.date ? new Date(d.date).getTime() : 0;
        const isSameDay = dDateStr === itemDateStr;
        const daysDiff = Math.abs(dTime - itemTime) / (1000 * 60 * 60 * 24);
        const isCloseDay = daysDiff <= 3;

        if (!isSameDay && !isCloseDay) return false;

        const dPrice = Number(d.purchasePrice || 0);
        const priceDiff = Math.abs(dPrice - item.price);
        const pricePctDiff = dPrice > 0 ? priceDiff / dPrice : 1;
        const isPriceClose = priceDiff < 0.05 || pricePctDiff < 0.02;

        const dSym = (d.symbol || "").toUpperCase();
        const itemSym = (item.symbol || "").toUpperCase();
        const dIsin = (d.isin || "").toUpperCase();
        const itemIsin = (item.isin || "").toUpperCase();

        const isSymbolMatch =
          dSym === itemSym ||
          (dIsin && itemIsin && dIsin === itemIsin) ||
          dSym === itemIsin ||
          dIsin === itemSym;

        if (isSymbolMatch) {
          return isPriceClose || isSameDay;
        }

        if (isSameDay && isPriceClose) {
          return true;
        }

        return false;
      });
    }

    if (matchedDoc) {
      matchedDocIds.add(matchedDoc.id);

      if (matchedDoc.id !== scalableDeterministicId) {
        const duplicateSnap = existingDocs.find((d) => d.id === scalableDeterministicId);
        if (duplicateSnap) {
          await batch.delete(txCollectionRef.doc(scalableDeterministicId));
          matchedDocIds.add(scalableDeterministicId);
          deduplicatedCount++;
          console.log(`[Scalable Sync] Removed duplicate document ${scalableDeterministicId}, linked original ${matchedDoc.id}`);
        }
      }

      const targetDocRef = txCollectionRef.doc(matchedDoc.id);
      const nativeGrps = item.isin ? (isinToNativeGroups.get(item.isin.toUpperCase()) || []) : [];
      const mergedGroups = syncNativeGroups && nativeGrps.length > 0 ?
        Array.from(new Set([...(matchedDoc.groups || (matchedDoc.group ? [matchedDoc.group] : [targetGroup])), ...nativeGrps])) :
        undefined;
      const updateFields: Record<string, unknown> = {
        externalId: item.id,
        source: "scalable_mcp",
        currency: item.currency || "EUR",
        isin: item.isin || matchedDoc.isin || null,
        lastSyncedAt: nowSyncIso,
        purchasePrice: item.fee !== undefined ? item.price : (matchedDoc.purchasePrice ? matchedDoc.purchasePrice : item.price),
        ...(mergedGroups ? { groups: mergedGroups } : {}),
      };
      if (item.fee !== undefined) {
        updateFields.fee = item.fee;
        updateFields.detailsSynced = true;
      }
      if (item.taxes !== undefined) {
        updateFields.taxes = item.taxes;
      }
      await batch.update(targetDocRef, updateFields);
      updatedCount++;
    } else {
      const docRef = txCollectionRef.doc(scalableDeterministicId);
      const nativeGrps = item.isin ? (isinToNativeGroups.get(item.isin.toUpperCase()) || []) : [];
      const initialGroups = syncNativeGroups && nativeGrps.length > 0 ?
        Array.from(new Set([targetGroup, ...nativeGrps])) :
        [targetGroup];
      await batch.set(
        docRef,
        {
          symbol: item.symbol,
          name: item.name,
          quantity: item.quantity,
          purchasePrice: item.price,
          currency: item.currency || "EUR",
          date: item.date,
          type: item.type,
          groups: initialGroups,
          source: "scalable_mcp",
          externalId: item.id,
          isin: item.isin || null,
          ...(item.fee !== undefined ? { fee: item.fee, detailsSynced: true } : {}),
          ...(item.taxes !== undefined ? { taxes: item.taxes } : {}),
          createdAt: nowSyncIso,
          lastSyncedAt: nowSyncIso,
        },
        { merge: true },
      );
      importedCount++;
    }

    if (!holdingSymbols.has(item.symbol)) {
      const derivedClass = deriveAssetClass(item.category, item.name);
      const update = scalableCategoryUpdate(existingAssets.get(item.symbol), derivedClass);
      if ("category" in update) {
        existingAssets.set(item.symbol, { ...existingAssets.get(item.symbol), ...update });
        await batch.set(
          db.doc(`portfolios/${userId}/assets/${item.symbol}`),
          { symbol: item.symbol, name: item.name, currency: item.currency || "EUR", ...update },
          { merge: true },
        );
      }
    }
  }

  // Fetch Scalable quotes also for non-held ISINs present in user's portfolio
  if (scalableSessionContext) {
    const netQtyBySymbol = new Map<string, number>();
    for (const d of existingDocs) {
      const sym = d.symbol || d.isin;
      if (!sym) continue;
      const qty = Number(d.quantity || 0);
      const isSell = (d.type || "BUY").toUpperCase() === "SELL";
      netQtyBySymbol.set(sym, (netQtyBySymbol.get(sym) || 0) + (isSell ? -qty : qty));
    }
    const candidateIsins = new Set<string>(fetchedCryptoIsins.filter((i) => !scalableQuotesMap[i]));
    for (const d of existingDocs) {
      const sym = d.symbol || d.isin || "";
      if ((netQtyBySymbol.get(sym) || 0) <= 0.000001) continue;
      const assetIsin = d.symbol ? (existingAssets.get(d.symbol)?.isin as string | undefined) : undefined;
      const isin = d.isin || assetIsin || (SCALABLE_ISIN_PATTERN.test(sym) ? sym : undefined);
      if (isin && SCALABLE_ISIN_PATTERN.test(isin) && !scalableQuotesMap[isin]) {
        candidateIsins.add(isin);
      }
    }
    if (candidateIsins.size > 0) {
      const extraQuotes = await fetchScalableSecurityQuotes(
        userId,
        db,
        Array.from(candidateIsins),
        scalableSessionContext,
      );
      const nowIso = new Date().toISOString();
      for (const [isin, q] of Object.entries(extraQuotes)) {
        if (!scalableQuotesMap[isin]) {
          scalableQuotesMap[isin] = {
            symbol: isin,
            shortName: q.shortName,
            longName: q.longName,
            regularMarketPrice: q.regularMarketPrice,
            hasDailyChange: q.regularMarketChangePercent !== undefined,
            ...(q.regularMarketChangePercent !== undefined ? { regularMarketChangePercent: q.regularMarketChangePercent } : {}),
            ...(q.regularMarketChange !== undefined ? { regularMarketChange: q.regularMarketChange } : {}),
            ytdChangePercent: q.ytdChangePercent ?? null,
            isOutdated: q.isOutdated === true,
            ...(q.marketTime ? { marketTime: q.marketTime } : {}),
            currency: q.currency,
            valuation: 0,
            updatedAt: nowIso,
          };
        }
      }
    }
  }

  // Cross-reference Scalable quotes with all user's portfolio symbols (tickers & ISINs)
  for (const d of [...existingDocs, ...fetchedTransactions]) {
    const isin = d.isin;
    const sym = d.symbol;
    if (sym && isin && scalableQuotesMap[isin] && !scalableQuotesMap[sym]) {
      const q = scalableQuotesMap[isin];
      scalableQuotesMap[sym] = {
        ...q,
        symbol: sym,
      };
      const symAssetRef = db.doc(`portfolios/${userId}/assets/${sym}`);
      await batch.set(
        symAssetRef,
        {
          symbol: sym,
          isin: isin,
          name: d.name || q.shortName,
          currentPrice: q.regularMarketPrice,
          regularMarketPrice: q.regularMarketPrice,
          currency: q.currency || "EUR",
          source: "scalable",
          lastSyncedAt: nowSyncIso,
        },
        { merge: true },
      );
    }
  }

  if (Object.keys(scalableQuotesMap).length > 0) {
    const quotesDocRef = db.doc(`portfolios/${userId}/settings/scalable_quotes`);
    await batch.set(quotesDocRef, scalableQuotesMap, { merge: true });
  }

  // Ensure target group (and optional native Scalable groups) exist in user settings (top-level & portfolios[])
  const prefRef = db.doc(`portfolios/${userId}/settings/preferences`);
  const prefSnap = await prefRef.get();
  if (prefSnap.exists) {
    const prefs = prefSnap.data() || {};
    const currentGroups = (prefs.groups as string[]) || ["Generale"];
    const neededGroups = new Set<string>([targetGroup]);
    if (syncNativeGroups) {
      for (const grp of fetchedPortfolioGroups) neededGroups.add(grp.name);
    }
    const missingGroups = Array.from(neededGroups).filter((g) => !currentGroups.includes(g));
    const prefUpdates: Record<string, unknown> = {};
    if (missingGroups.length > 0) {
      prefUpdates.groups = [...currentGroups, ...missingGroups].sort();
    }
    if (Array.isArray(prefs.portfolios) && prefs.portfolios.length > 0) {
      const defaultPortId = typeof prefs.defaultPortfolioId === "string" ? prefs.defaultPortfolioId : undefined;
      let portfoliosChanged = false;
      const nextPortfolios = (prefs.portfolios as Array<Record<string, unknown>>).map((p, idx) => {
        const isTarget = defaultPortId ? p.id === defaultPortId : (p.isDefault === true || idx === 0);
        if (!isTarget || !Array.isArray(p.groups)) return p;
        const pGroups = p.groups as string[];
        const pMissing = Array.from(neededGroups).filter((g) => !pGroups.includes(g));
        if (pMissing.length === 0) return p;
        portfoliosChanged = true;
        return { ...p, groups: [...pGroups, ...pMissing].sort() };
      });
      if (portfoliosChanged) {
        prefUpdates.portfolios = nextPortfolios;
      }
    }
    if (Object.keys(prefUpdates).length > 0) {
      await batch.update(prefRef, prefUpdates);
    }
  }

  // Con DPoP un elenco vuoto è un dato reale e va salvato; una sezione fallita lascia i dati precedenti
  const shouldSave = (section: ScalableSyncSection, count: number) =>
    isDpop ? !failedSections.has(section) : count > 0;

  if (shouldSave("watchlist", fetchedWatchlist.length)) {
    const wlDocRef = db.doc(`portfolios/${userId}/settings/scalable_watchlist`);
    await batch.set(
      wlDocRef,
      {
        items: fetchedWatchlist,
        updatedAt: nowSyncIso,
      },
      { merge: true },
    );
  }

  if (shouldSave("portfolioGroups", fetchedPortfolioGroups.length)) {
    const pgDocRef = db.doc(`portfolios/${userId}/settings/scalable_portfolio_groups`);
    await batch.set(
      pgDocRef,
      {
        groups: fetchedPortfolioGroups,
        updatedAt: nowSyncIso,
      },
      { merge: true },
    );
  }

  if (fetchedPortfolioSeries.length > 0) {
    const pcDocRef = db.doc(`portfolios/${userId}/settings/scalable_portfolio_chart`);
    await batch.set(
      pcDocRef,
      {
        portfolioId: resolvedPortfolioId || null,
        series: fetchedPortfolioSeries,
        updatedAt: nowSyncIso,
      },
      { merge: true },
    );
  }

  if (shouldSave("savingsPlans", fetchedSavingsPlans.length)) {
    const spDocRef = db.doc(`portfolios/${userId}/settings/scalable_savings_plans`);
    const totalMonthlyAmount = fetchedSavingsPlans
      .filter((p) => p.status === "ACTIVE")
      .reduce((sum, p) => sum + p.amount, 0);

    await batch.set(
      spDocRef,
      {
        plans: fetchedSavingsPlans,
        totalMonthlyAmount,
        updatedAt: nowSyncIso,
      },
      { merge: true },
    );
  }

  if (shouldSave("priceAlerts", fetchedPriceAlerts.length)) {
    const alertsDocRef = db.doc(`portfolios/${userId}/settings/scalable_price_alerts`);
    await batch.set(
      alertsDocRef,
      {
        alerts: fetchedPriceAlerts,
        updatedAt: nowSyncIso,
      },
      { merge: true },
    );
  }

  if (fetchedCashEvents.length > 0 && !failedSections.has("cashEvents")) {
    const round2 = (n: number) => Math.round(n * 100) / 100;
    const sumByType = (matcher: RegExp) =>
      round2(
        fetchedCashEvents
          .filter((e) => matcher.test(e.type))
          .reduce((s, e) => s + e.amount, 0),
      );
    const cashEventsRef = db.doc(`portfolios/${userId}/settings/scalable_cash_events`);
    await batch.set(
      cashEventsRef,
      {
        events: fetchedCashEvents.slice(0, 200),
        dividendsTotal: sumByType(/DISTRIBUTION|DIVIDEND/),
        interestTotal: sumByType(/INTEREST/),
        taxesTotal: sumByType(/^TAX$|TAX_/),
        depositsTotal: sumByType(/DEPOSIT/),
        withdrawalsTotal: sumByType(/WITHDRAWAL/),
        updatedAt: nowSyncIso,
      },
      { merge: true },
    );
  }

  if (fetchedTaxReport) {
    const taxDocRef = db.doc(`portfolios/${userId}/settings/scalable_tax_report`);
    await batch.set(taxDocRef, fetchedTaxReport, { merge: true });
  }

  const hasItems = (value: unknown) => Array.isArray(value) && value.length > 0;
  // Se una parte della liquidità non è arrivata si usa l'ultimo valore noto, mai zero
  const previousNumber = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);
  const brokerCash = failedSections.has("limits") ? previousNumber(config.brokerCashBalance) : cashBalance;
  const overnightCash = failedSections.has("overnight") ?
    previousNumber(config.overnightBalance) ?? 0 :
    overnightInfo?.balance ?? 0;
  const totalCashBalance = brokerCash === undefined ?
    undefined :
    Math.round((brokerCash + overnightCash) * 100) / 100;
  const configUpdates: Record<string, unknown> = {
    status: "connected",
    lastSyncedAt: nowSyncIso,
    errorMessage: FieldValue.delete(),
  };
  if (!failedSections.has("transactions")) configUpdates.syncedTransactionsCount = fetchedTransactions.length;
  if (!failedSections.has("priceAlerts")) configUpdates.priceAlertsCount = fetchedPriceAlerts.length;
  if (totalCashBalance !== undefined) {
    configUpdates.cashBalance = totalCashBalance;
    configUpdates.brokerCashBalance = brokerCash;
  }
  if (resolvedPortfolioId) configUpdates.selectedPortfolioId = resolvedPortfolioId;
  if (availablePortfolioIds && availablePortfolioIds.length > 0) {
    configUpdates.availablePortfolioIds = availablePortfolioIds;
  }
  if (buyingPowerInfo) {
    configUpdates.buyingPower = buyingPowerInfo;
  }
  if (overnightInfo) {
    configUpdates.overnightBalance = overnightInfo.balance;
    if (overnightInfo.interestRate !== undefined) {
      configUpdates.overnightInterestRate = overnightInfo.interestRate;
      // Popola il tasso stimato solo se l'utente non lo ha già impostato manualmente
      if (config.interestRate === undefined && config.interestPlan !== "custom") {
        configUpdates.interestRate = overnightInfo.interestRate;
      }
    }
    if (overnightInfo.accruedAmount !== undefined) {
      configUpdates.overnightAccruedInterest = overnightInfo.accruedAmount;
    }
    if (overnightInfo.estimatedNextPayoutAmount !== undefined) {
      configUpdates.overnightEstimatedNextPayout = overnightInfo.estimatedNextPayoutAmount;
    }
    if (overnightInfo.nextPayoutDate !== undefined) {
      configUpdates.overnightNextPayoutDate = overnightInfo.nextPayoutDate;
    }
    if (overnightInfo.lifetimeAccruedAmount !== undefined) {
      configUpdates.overnightLifetimeAccrued = overnightInfo.lifetimeAccruedAmount;
    }
    if (overnightInfo.interestBearingAmount !== undefined) {
      configUpdates.overnightInterestBearingAmount = overnightInfo.interestBearingAmount;
    }
  } else if (isDpop && !failedSections.has("overnight")) {
    configUpdates.overnightBalance = FieldValue.delete();
  }
  if (fixedTermBalance !== undefined) {
    configUpdates.fixedTermBalance = fixedTermBalance;
  } else if (isDpop && !failedSections.has("fixedTerm")) {
    configUpdates.fixedTermBalance = FieldValue.delete();
  }
  if (fixedTermAccounts && fixedTermAccounts.length > 0) {
    configUpdates.fixedTermAccounts = fixedTermAccounts;
  } else if (fixedTermBalance === undefined && !isDemo && !failedSections.has("fixedTerm")) {
    configUpdates.fixedTermAccounts = FieldValue.delete();
  }
  if (fetchedTaxReport) {
    configUpdates.taxLossesTotal = fetchedTaxReport.totalActiveLosses;
  }
  if (isDpop) {
    if (!failedSections.has("wealth")) configUpdates.wealthPortfolios = wealthPortfolios;
    if (!failedSections.has("retirement")) configUpdates.retirementAccounts = retirementAccounts;
    // Lo scollegamento può arrivare a metà sincronizzazione: non va annullato riscrivendo "connected"
    const secretSnap = await scalableSecretsRef(db, userId).get();
    if (!secretSnap.data()?.apiToken) {
      throw new HttpsError("aborted", "Conto scollegato durante la sincronizzazione.");
    }
  }
  await batch.update(configDocRef, configUpdates);

  await batch.commit();

  return {
    success: true,
    importedCount,
    updatedCount,
    deduplicatedCount,
    totalTransactions: fetchedTransactions.length,
    savingsPlansCount: fetchedSavingsPlans.length,
    priceAlertsCount: fetchedPriceAlerts.length,
    cashBalance: totalCashBalance,
    taxLossesTotal: fetchedTaxReport ? fetchedTaxReport.totalActiveLosses : 0,
    // Wealth e previdenza non sono offerti a tutti: l'errore conta solo per chi ha già quei conti
    incompleteSections: Array.from(failedSections).filter((section) =>
      section === "wealth" ? hasItems(config.wealthPortfolios) :
        section === "retirement" ? hasItems(config.retirementAccounts) : true),
    syncedAt: nowSyncIso,
  };
  } finally {
    await releaseSyncLock(db, userId);
  }
});

/**
 * Callable Function to fetch Scalable Capital savings plans on-demand.
 */
export const getScalableSavingsPlans = onCall(async (request: CallableRequest<ForceRefreshData>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
  const db = getFirestore();
  await enforceRateLimit(db, userId, "getScalableSavingsPlans", { windowMs: 60_000, maxInWindow: 30 });

  const configSnap = await readScalableConfig(db, userId);
  if (!configSnap.exists) {
    throw new HttpsError("failed-precondition", "Integrazione Scalable non configurata.");
  }
  const config = configSnap.data();
  if (!config || !config.apiToken) {
    throw new HttpsError("failed-precondition", "Token Scalable mancante.");
  }

  const apiToken = config.apiToken as string;
  const isDemo = isDemoToken(apiToken);
  if (isDemo) {
    if (!isEmulatorEnv()) {
      throw new HttpsError("failed-precondition", "Modalità demo disponibile solo in sviluppo.");
    }
    const plans = getDemoScalableSavingsPlans();
    const totalMonthlyAmount = plans.reduce((s, p) => s + p.amount, 0);
    return { success: true, plans, totalMonthlyAmount };
  }

  if (config.dpopPrivateKey && config.dpopPublicKeyJwk) {
    const spDocRef = db.doc(`portfolios/${userId}/settings/scalable_savings_plans`);
    if (!request.data?.forceRefresh) {
      const spSnap = await spDocRef.get();
      if (spSnap.exists) {
        const data = spSnap.data() as { plans: ScalableSavingsPlanPayload[]; totalMonthlyAmount: number };
        return { success: true, plans: data.plans || [], totalMonthlyAmount: data.totalMonthlyAmount || 0 };
      }
    }

    try {
      const session = await resolveScalableSessionContext(userId, db);
      if (!session) throw new Error("Sessione Scalable non disponibile.");
      const res = await executeScalableGraphQL(
        BROKER_SAVINGS_PLANS_QUERY,
        { accountId: session.accountId, portfolioId: session.portfolioId },
        "BrokerSavingsPlans",
        session.keyPair,
        session.accessToken,
        session.refreshToken,
        userId,
        db,
        session.idToken,
        session.sessionId,
      );
      const plans = parseSavingsPlansFromBrokerData(res.data?.account?.brokerPortfolio);
      const totalMonthlyAmount = plans.filter((p) => p.status === "ACTIVE").reduce((s, p) => s + p.amount, 0);
      await spDocRef.set({ plans, totalMonthlyAmount, updatedAt: new Date().toISOString() }, { merge: true });
      return { success: true, plans, totalMonthlyAmount };
    } catch (e) {
      throw new HttpsError(
        "unavailable",
        sanitizeErrorForClient(e, "Errore nel recupero dei piani PAC."),
      );
    }
  }

  if (!isLegacyMcpEnabled()) {
    throw new HttpsError(
      "failed-precondition",
      "La sessione non usa il flusso ufficiale DPoP. Scollega e ricollega il conto Scalable.",
    );
  }

  // Live MCP call
  const serverUrl = (config.serverUrl as string) || DEFAULT_SCALABLE_MCP_URL;
  let client: Client | null = null;
  try {
    client = await createMcpClient(serverUrl, apiToken);
    const spRes = await client.callTool({ name: "get_savings_plans", arguments: {} });
    const content = Array.isArray(spRes.content) ? spRes.content : [];
    let plans: ScalableSavingsPlanPayload[] = [];
    if (content.length > 0) {
      const first = content[0] as { type: string; text?: string };
      if (first.type === "text" && first.text) {
        const parsed = JSON.parse(first.text);
        const list = Array.isArray(parsed) ? parsed : (parsed.savingsPlans || parsed.plans || parsed.data || []);
        plans = list.map((item: Record<string, unknown>, index: number) => ({
          id: (item.id || item.planId || `sc_sp_${index}`) as string,
          symbol: (item.symbol || item.ticker || item.isin || "UNKNOWN") as string,
          name: (item.name || item.title || item.symbol || "Piano Scalable") as string,
          amount: Number(item.amount || item.periodicAmount || 0),
          frequency: "monthly",
          dayOfMonth: Number(item.dayOfMonth || 2),
          nextExecutionDate: (item.nextExecutionDate || item.nextDate || "") as string,
          status: String(item.status || "ACTIVE").toUpperCase() === "PAUSED" ? "PAUSED" : "ACTIVE",
          targetAllocationPercent: item.targetAllocationPercent ? Number(item.targetAllocationPercent) : undefined,
        }));
      }
    }
    const totalMonthlyAmount = plans.filter((p) => p.status === "ACTIVE").reduce((s, p) => s + p.amount, 0);

    const spDocRef = db.doc(`portfolios/${userId}/settings/scalable_savings_plans`);
    await spDocRef.set({
      plans,
      totalMonthlyAmount,
      updatedAt: new Date().toISOString(),
    }, { merge: true });

    return { success: true, plans, totalMonthlyAmount };
  } catch (err: unknown) {
    const e = err as Error;
    throw new HttpsError("unavailable", `Errore nel recupero dei piani PAC: ${e.message}`);
  } finally {
    if (client) {
      try {
        await client.close();
      } catch (c) {
        console.warn("Error closing client:", c);
      }
    }
  }
});

/**
 * Callable Function to fetch Scalable Capital price alerts on-demand.
 */
export const getScalablePriceAlerts = onCall(async (request: CallableRequest<ForceRefreshData>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
  const db = getFirestore();
  await enforceRateLimit(db, userId, "getScalablePriceAlerts", { windowMs: 60_000, maxInWindow: 30 });

  const configSnap = await readScalableConfig(db, userId);
  if (!configSnap.exists) {
    throw new HttpsError("failed-precondition", "Integrazione Scalable non configurata.");
  }
  const config = configSnap.data();
  if (!config || !config.apiToken) {
    throw new HttpsError("failed-precondition", "Token Scalable mancante.");
  }

  const apiToken = config.apiToken as string;
  const isDemo = isDemoToken(apiToken);
  if (isDemo) {
    if (!isEmulatorEnv()) {
      throw new HttpsError("failed-precondition", "Modalità demo disponibile solo in sviluppo.");
    }
    const alerts = getDemoScalablePriceAlerts();
    return { success: true, alerts };
  }

  if (config.dpopPrivateKey && config.dpopPublicKeyJwk) {
    const alertsDocRef = db.doc(`portfolios/${userId}/settings/scalable_price_alerts`);
    // Di default su chiamata on-demand aggiorna direttamente da Scalable (a meno che forceRefresh === false)
    const forceRefresh = request.data?.forceRefresh !== false;
    if (!forceRefresh) {
      const alertsSnap = await alertsDocRef.get();
      if (alertsSnap.exists) {
        const data = alertsSnap.data() as { alerts: ScalablePriceAlertPayload[] };
        return { success: true, alerts: data.alerts || [] };
      }
    }

    try {
      const session = await resolveScalableSessionContext(userId, db);
      if (!session) throw new Error("Sessione Scalable non disponibile.");
      const secRes = await executeScalableGraphQL(
        BROKER_PRICE_ALERTS_QUERY,
        { accountId: session.accountId, portfolioId: session.portfolioId, activeOnly: false },
        "BrokerPriceAlerts",
        session.keyPair,
        session.accessToken,
        session.refreshToken,
        userId,
        db,
        session.idToken,
        session.sessionId,
      );
      const cryptoRes = await executeScalableGraphQL(
        BROKER_CRYPTO_PRICE_ALERTS_QUERY,
        { accountId: session.accountId, portfolioId: session.portfolioId },
        "BrokerCryptoPriceAlerts",
        session.keyPair,
        secRes.currentAccessToken,
        secRes.currentRefreshToken,
        userId,
        db,
        secRes.currentIdToken,
        secRes.currentSessionId,
      ).catch(() => null);
      const alerts = parsePriceAlertsFromBrokerData(secRes.data, cryptoRes?.data);
      await alertsDocRef.set({ alerts, updatedAt: new Date().toISOString() }, { merge: true });
      return { success: true, alerts };
    } catch (e) {
      throw new HttpsError(
        "unavailable",
        sanitizeErrorForClient(e, "Errore nel recupero dei price alert."),
      );
    }
  }

  if (!isLegacyMcpEnabled()) {
    throw new HttpsError(
      "failed-precondition",
      "La sessione non usa il flusso ufficiale DPoP. Scollega e ricollega il conto Scalable.",
    );
  }

  // Live MCP call
  const serverUrl = (config.serverUrl as string) || DEFAULT_SCALABLE_MCP_URL;
  let client: Client | null = null;
  try {
    client = await createMcpClient(serverUrl, apiToken);
    const alertRes = await client.callTool({ name: "get_price_alerts", arguments: {} });
    const content = Array.isArray(alertRes.content) ? alertRes.content : [];
    let alerts: ScalablePriceAlertPayload[] = [];
    if (content.length > 0) {
      const first = content[0] as { type: string; text?: string };
      if (first.type === "text" && first.text) {
        const parsed = JSON.parse(first.text);
        const list = Array.isArray(parsed) ? parsed : (parsed.priceAlerts || parsed.alerts || parsed.data || []);
        alerts = list.map((item: Record<string, unknown>, index: number) => ({
          id: (item.id || item.alertId || `sc_alert_${index}`) as string,
          symbol: (item.symbol || item.ticker || item.isin || "UNKNOWN") as string,
          name: (item.name || item.title || item.symbol || "Alert Scalable") as string,
          targetPrice: Number(item.targetPrice || item.price || item.threshold || 0),
          direction: String(item.direction || item.condition || "BELOW").toUpperCase().includes("ABOVE") ? "ABOVE" : "BELOW",
          currentPriceAtCreation: item.currentPriceAtCreation ? Number(item.currentPriceAtCreation) : undefined,
          status: String(item.status || "ACTIVE").toUpperCase() === "TRIGGERED" ? "TRIGGERED" : "ACTIVE",
          createdAt: (item.createdAt || item.date || new Date().toISOString()) as string,
          triggeredAt: item.triggeredAt ? (item.triggeredAt as string) : undefined,
          note: item.note ? (item.note as string) : undefined,
        }));
      }
    }

    const alertsDocRef = db.doc(`portfolios/${userId}/settings/scalable_price_alerts`);
    await alertsDocRef.set({
      alerts,
      updatedAt: new Date().toISOString(),
    }, { merge: true });

    return { success: true, alerts };
  } catch (err: unknown) {
    const e = err as Error;
    throw new HttpsError("unavailable", `Errore nel recupero dei price alert: ${e.message}`);
  } finally {
    if (client) {
      try {
        await client.close();
      } catch (c) {
        console.warn("Error closing client:", c);
      }
    }
  }
});

/**
 * Callable Function to fetch Scalable Capital tax report on-demand.
 */
export const getScalableTaxReport = onCall(async (request: CallableRequest) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
  const db = getFirestore();

  const configSnap = await readScalableConfig(db, userId);
  if (!configSnap.exists) {
    throw new HttpsError("failed-precondition", "Integrazione Scalable non configurata.");
  }
  const config = configSnap.data();
  if (!config || !config.apiToken) {
    throw new HttpsError("failed-precondition", "Token Scalable mancante.");
  }

  const apiToken = config.apiToken as string;
  const isDemo = isDemoToken(apiToken);
  if (isDemo) {
    if (!isEmulatorEnv()) {
      throw new HttpsError("failed-precondition", "Modalità demo disponibile solo in sviluppo.");
    }
    const report = getDemoScalableTaxReport();
    return { success: true, report };
  }

  const taxDocRef = db.doc(`portfolios/${userId}/settings/scalable_tax_report`);
  const taxSnap = await taxDocRef.get();

  if (config.dpopPrivateKey && config.dpopPublicKeyJwk) {
    const txSnap = await db.collection(`portfolios/${userId}/transactions`)
      .where("source", "==", "scalable_mcp")
      .get();
    const txs: ScalableTransactionPayload[] = txSnap.docs.map((d) => {
      const val = d.data();
      return {
        id: d.id,
        symbol: val.symbol,
        name: val.name,
        quantity: val.quantity,
        price: val.purchasePrice,
        date: val.date,
        type: val.type,
        category: val.category,
        isin: val.isin,
        fee: val.fee,
      };
    });

    const report = calculateTaxReportFromTransactions(txs);
    await taxDocRef.set(report, { merge: true });
    return { success: true, report };
  }

  if (!isLegacyMcpEnabled()) {
    if (taxSnap.exists) {
      return { success: true, report: taxSnap.data() as ScalableTaxReportPayload };
    }
    throw new HttpsError(
      "failed-precondition",
      "La sessione non usa il flusso ufficiale DPoP. Scollega e ricollega il conto Scalable.",
    );
  }

  // Live MCP call
  const serverUrl = (config.serverUrl as string) || DEFAULT_SCALABLE_MCP_URL;
  let client: Client | null = null;
  try {
    client = await createMcpClient(serverUrl, apiToken);
    const toolsResult = await client.listTools();
    const toolNames = toolsResult.tools.map((t) => t.name);

    if (
      toolNames.includes("get_tax_losses") ||
      toolNames.includes("get_tax_overview") ||
      toolNames.includes("get_tax_report") ||
      toolNames.includes("tax_losses")
    ) {
      const taxTool = toolNames.find((n) =>
        ["get_tax_losses", "get_tax_overview", "get_tax_report", "tax_losses"].includes(n),
      )!;
      const taxRes = await client.callTool({ name: taxTool, arguments: {} });
      const taxContent = Array.isArray(taxRes.content) ? taxRes.content : [];
      if (taxContent.length > 0) {
        const first = taxContent[0] as { type: string; text?: string };
        if (first.type === "text" && first.text) {
          const parsed = JSON.parse(first.text);
          const totalActiveLosses = Number(
            parsed.totalActiveLosses || parsed.totalLosses || parsed.minusvalenze || 0,
          );
          const potentialTaxSavings = Number(
            parsed.potentialTaxSavings || Math.round(totalActiveLosses * 0.26 * 100) / 100,
          );
          const report: ScalableTaxReportPayload = {
            totalActiveLosses,
            potentialTaxSavings,
            lossesExpiringThisYear: Number(parsed.lossesExpiringThisYear || 0),
            realizedGainsCurrentYear: Number(parsed.realizedGainsCurrentYear || 0),
            realizedLossesCurrentYear: Number(parsed.realizedLossesCurrentYear || 0),
            netRealizedCurrentYear: Number(parsed.netRealizedCurrentYear || 0),
            buckets: Array.isArray(parsed.buckets) ? parsed.buckets : [],
            realizedTrades: Array.isArray(parsed.realizedTrades) ? parsed.realizedTrades : [],
            lastCalculatedAt: new Date().toISOString(),
            source: "mcp",
          };

          await taxDocRef.set(report, { merge: true });
          return { success: true, report };
        }
      }
    }

    if (taxSnap.exists) {
      return { success: true, report: taxSnap.data() as ScalableTaxReportPayload };
    }

    const fallbackReport: ScalableTaxReportPayload = {
      totalActiveLosses: 0,
      potentialTaxSavings: 0,
      lossesExpiringThisYear: 0,
      realizedGainsCurrentYear: 0,
      realizedLossesCurrentYear: 0,
      netRealizedCurrentYear: 0,
      buckets: [],
      realizedTrades: [],
      lastCalculatedAt: new Date().toISOString(),
      source: "calculated",
    };
    return { success: true, report: fallbackReport };
  } catch (err: unknown) {
    if (taxSnap.exists) {
      return { success: true, report: taxSnap.data() as ScalableTaxReportPayload };
    }
    throw new HttpsError("unavailable", sanitizeErrorForClient(err, "Errore nel recupero del report fiscale."));
  } finally {
    if (client) {
      try {
        await client.close();
      } catch (c) {
        console.warn("Error closing client:", c);
      }
    }
  }
});

/**
 * Callable Function to start the official Scalable Capital Device Authorization Grant flow (RFC 8628).
 */
export const startScalableDeviceAuth = onCall(async (request: CallableRequest<Record<string, never>>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
  const db = getFirestore();
  await enforceRateLimit(db, userId, "startScalableDeviceAuth", {
    minIntervalMs: 2000,
    windowMs: 60_000,
    maxInWindow: 8,
  });

  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const privateKeyPem = privateKey.export({ format: "pem", type: "pkcs8" }) as string;
  const jwk = publicKey.export({ format: "jwk" });
  const publicJwk = {
    kty: jwk.kty!,
    crv: jwk.crv!,
    x: jwk.x!,
    y: jwk.y!,
  };

  const keyPair = {
    privateKey: privateKeyPem,
    publicJwk,
  };

  const deviceUrl = `${SCALABLE_ISSUER}/oauth/device/code`;
  const deviceRes = await postScalableOAuthForm(
    deviceUrl,
    {
      client_id: SCALABLE_CLIENT_ID,
      audience: SCALABLE_AUDIENCE,
      scope: "offline_access openid email",
    },
    keyPair,
  );
  const deviceData = deviceRes.data as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    verification_uri_complete?: string;
    expires_in?: number;
    interval?: number;
    error?: string;
    error_description?: string;
  };

  if (!deviceRes.ok || !deviceData.device_code || !deviceData.user_code) {
    console.warn("[startScalableDeviceAuth] OAuth device/code error:", deviceData.error, deviceData.error_description);
    throw new HttpsError(
      "unavailable",
      "Impossibile avviare la sessione di collegamento Scalable. Riprova tra poco.",
    );
  }

  const pendingDocRef = scalablePendingAuthRef(db, userId);
  const expiresIn = deviceData.expires_in || 900;
  await pendingDocRef.set(
    encryptSecretFields(
      {
        deviceCode: deviceData.device_code,
        userCode: deviceData.user_code,
        dpopPrivateKey: privateKeyPem,
        dpopPublicKeyJwk: publicJwk,
        expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
        createdAt: new Date().toISOString(),
      },
      PENDING_AUTH_SECRET_KEYS,
    ),
  );

  return {
    userCode: deviceData.user_code,
    verificationUri: deviceData.verification_uri || `${SCALABLE_ISSUER}/activate`,
    verificationUriComplete:
      deviceData.verification_uri_complete ||
      `${SCALABLE_ISSUER}/activate?user_code=${encodeURIComponent(deviceData.user_code)}`,
    expiresIn,
    interval: deviceData.interval || 5,
  };
});

/**
 * Callable Function to poll Scalable Capital for device code authorization.
 */
export const pollScalableDeviceAuth = onCall(async (request: CallableRequest<Record<string, never>>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
  const db = getFirestore();
  await enforceRateLimit(db, userId, "pollScalableDeviceAuth", { minIntervalMs: 800 });
  const pendingDocRef = scalablePendingAuthRef(db, userId);
  const pendingSnap = await pendingDocRef.get();

  if (!pendingSnap.exists) {
    return { status: "not_found", message: "Nessuna sessione di autorizzazione in sospeso." };
  }

  const pending = decryptSecretFields(pendingSnap.data() || {}, PENDING_AUTH_SECRET_KEYS) as {
    deviceCode: string;
    userCode: string;
    dpopPrivateKey: string;
    dpopPublicKeyJwk: { kty: string; crv: string; x: string; y: string };
    expiresAt: string;
    createdAt?: string;
    mfaSessionId?: string;
    accessToken?: string;
    refreshToken?: string;
    idToken?: string;
    expiresIn?: number;
    personId?: string;
  };

  const keyPair = {
    privateKey: pending.dpopPrivateKey,
    publicJwk: pending.dpopPublicKeyJwk,
  };

  if (new Date(pending.expiresAt) < new Date()) {
    await pendingDocRef.delete();
    await revokeScalableCredentials(pending.refreshToken, pending.accessToken, keyPair);
    return { status: "expired", message: "Codice sessione scaduto. Riprova." };
  }

  // "Annulla" (o un nuovo collegamento) può arrivare mentre questa richiesta è in volo
  const isStillPending = async () => {
    const snap = await pendingDocRef.get();
    return snap.exists && snap.data()?.createdAt === pending.createdAt;
  };
  const abandonLogin = async (accessToken?: string | null, refreshToken?: string | null) => {
    await revokeScalableCredentials(refreshToken, accessToken, keyPair);
    return { status: "not_found", message: "Collegamento annullato." };
  };

  const persistCompletedLogin = async (
    accessToken: string,
    refreshToken: string | undefined | null,
    idToken: string | undefined | null,
    expiresIn: number | undefined,
  ) => {
    if (!(await isStillPending())) return abandonLogin(accessToken, refreshToken);
    const expiresAt = expiresIn ?
      new Date(Date.now() + expiresIn * 1000).toISOString() :
      undefined;
    const extractedSessionId = extractSessionIdFromToken(accessToken, idToken || undefined);
    await writeScalableConfig(
      db,
      userId,
      {
        enabled: true,
        apiToken: accessToken,
        refreshToken: refreshToken || null,
        idToken: idToken || null,
        sessionId: extractedSessionId || null,
        tokenExpiresAt: expiresAt,
        dpopPrivateKey: pending.dpopPrivateKey,
        dpopPublicKeyJwk: pending.dpopPublicKeyJwk,
        serverUrl: DEFAULT_SCALABLE_MCP_URL,
        status: "connected",
        readOnly: true,
        autoSync: true,
        lastTestedAt: new Date().toISOString(),
        errorMessage: FieldValue.delete(),
      },
      "merge",
    );
    await pendingDocRef.delete();
    return {
      status: "authorized",
      success: true,
      message: "Conto Scalable Capital collegato con successo!",
      expiresIn,
    };
  };

  // Phase 2: If we are already waiting for 2FA smartphone confirmation
  if (pending.mfaSessionId && pending.accessToken && pending.personId) {
    try {
      const mfaStatus = await validate2faOnLogin(
        keyPair,
        pending.accessToken,
        pending.personId,
        pending.mfaSessionId,
      );
      console.log(`[Scalable 2FA] status: ${mfaStatus}`);

      if (mfaStatus === "SUCCESS") {
        return await persistCompletedLogin(
          pending.accessToken,
          pending.refreshToken,
          pending.idToken,
          pending.expiresIn,
        );
      }

      if (mfaStatus === "PENDING" || !mfaStatus) {
        return {
          status: "2fa_pending",
          message: "📱 In attesa di approvazione della notifica 2FA sul tuo smartphone...",
        };
      }

      await pendingDocRef.delete();
      await revokeScalableCredentials(pending.refreshToken, pending.accessToken, keyPair);
      return {
        status: "denied",
        message: mfaStatus === "DENY" ?
          "Accesso rifiutato dall'app sullo smartphone." :
          "Richiesta 2FA scaduta sullo smartphone. Riprova il collegamento.",
      };
    } catch (valErr) {
      console.warn("[Scalable 2FA] Error polling 2FA validation status:", valErr);
      return {
        status: "2fa_pending",
        message: "📱 In attesa di approvazione della notifica 2FA sul tuo smartphone...",
      };
    }
  }

  // Phase 1.5: Token already issued, 2FA check previously failed transiently -> retry 2FA check/start
  if (pending.accessToken && pending.personId && !pending.mfaSessionId) {
    try {
      const twoFaState = await fetchLogin2faState(keyPair, pending.accessToken, pending.personId);
      if (twoFaState.enabled && !twoFaState.hasApprovedSession) {
        const mfaSessionId = await start2faOnLogin(keyPair, pending.accessToken, pending.personId);
        if (!mfaSessionId) {
          return { status: "pending" };
        }
        await pendingDocRef.update(encryptSecretFields({ mfaSessionId }, PENDING_AUTH_SECRET_KEYS));
        return {
          status: "2fa_pending",
          message: "📱 Notifica 2FA inviata! Apri l'app Scalable Capital sul tuo smartphone e tocca 'Conferma' per completare l'accesso.",
        };
      }
      return await persistCompletedLogin(
        pending.accessToken,
        pending.refreshToken,
        pending.idToken,
        pending.expiresIn,
      );
    } catch (retryTwoFaErr) {
      console.warn("[Scalable Device Auth] Retrying 2FA state check:", retryTwoFaErr);
      return { status: "pending" };
    }
  }

  // Phase 1: Browser OAuth Device Code polling
  const tokenRes = await postScalableOAuthForm(
    SCALABLE_TOKEN_ENDPOINT,
    {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: pending.deviceCode,
      client_id: SCALABLE_CLIENT_ID,
    },
    keyPair,
  );
  const tokenData = tokenRes.data as {
    access_token?: string;
    refresh_token?: string;
    id_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (tokenRes.ok && tokenData.access_token) {
    await verifyScalableAccessToken(tokenData.access_token);
    const personId = extractPersonIdFromToken(tokenData.access_token, tokenData.id_token);
    if (!personId) {
      console.error("[Scalable Device Auth] Impossibile estrarre personId dai token", {
        hasAccessToken: !!tokenData.access_token,
        hasIdToken: !!tokenData.id_token,
        hasRefreshToken: !!tokenData.refresh_token,
      });
      throw new HttpsError("internal", "Impossibile estrarre l'identificativo account dai token Scalable.");
    }

    if (!(await isStillPending())) return abandonLogin(tokenData.access_token, tokenData.refresh_token);

    // Salva subito i token nello stato pending (il device_code è monouso): se il check 2FA
    // fallisce in modo transitorio, il poll successivo entra nella Phase 1.5 senza scartare il token.
    await pendingDocRef.update(
      encryptSecretFields(
        {
          accessToken: tokenData.access_token,
          refreshToken: tokenData.refresh_token || null,
          idToken: tokenData.id_token || null,
          expiresIn: tokenData.expires_in || 3600,
          personId,
        },
        PENDING_AUTH_SECRET_KEYS,
      ),
    );

    try {
      const twoFaState = await fetchLogin2faState(keyPair, tokenData.access_token, personId);
      console.log("[Scalable Device Auth] 2FA status check:", twoFaState);
      if (twoFaState.enabled && !twoFaState.hasApprovedSession) {
        const mfaSessionId = await start2faOnLogin(keyPair, tokenData.access_token, personId);
        if (!mfaSessionId) {
          return { status: "pending" };
        }
        await pendingDocRef.update({ mfaSessionId });
        return {
          status: "2fa_pending",
          message: "📱 Notifica 2FA inviata! Apri l'app Scalable Capital sul tuo smartphone e tocca 'Conferma' per completare l'accesso.",
        };
      }
      return await persistCompletedLogin(
        tokenData.access_token,
        tokenData.refresh_token,
        tokenData.id_token,
        tokenData.expires_in,
      );
    } catch (twoFaErr) {
      // Mai saltare la verifica 2FA silenziosamente in caso di errore di rete/backend
      console.warn("[Scalable Device Auth] Warning during 2FA state check/start, will retry:", twoFaErr);
      return { status: "pending" };
    }
  }

  if (tokenData.error === "authorization_pending") {
    return { status: "pending" };
  }
  if (tokenData.error === "slow_down") {
    return { status: "slow_down" };
  }
  if (tokenData.error === "expired_token") {
    await pendingDocRef.delete();
    return { status: "expired", message: "Codice di autorizzazione scaduto. Riprova." };
  }
  if (tokenData.error === "access_denied") {
    await pendingDocRef.delete();
    return { status: "denied", message: "Accesso rifiutato dall'utente su Scalable Capital." };
  }

  return {
    status: "error",
    message: tokenData.error_description || tokenData.error || "Verifica autorizzazione in corso...",
  };
});

/**
 * Pulisce lo stato pending di autorizzazione su annullamento lato client.
 */
export const cancelScalableDeviceAuth = onCall(async (request: CallableRequest<Record<string, never>>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
  const db = getFirestore();
  const pendingRef = scalablePendingAuthRef(db, userId);
  const snap = await pendingRef.get();
  await pendingRef.delete();
  // Se il codice era già stato confermato (es. attesa 2FA) i token esistono: vanno revocati
  try {
    const pending = decryptSecretFields(snap.data() || {}, PENDING_AUTH_SECRET_KEYS);
    if (pending.accessToken && pending.dpopPrivateKey && pending.dpopPublicKeyJwk) {
      await revokeScalableCredentials(pending.refreshToken, pending.accessToken, {
        privateKey: pending.dpopPrivateKey as string,
        publicJwk: pending.dpopPublicKeyJwk as ScalableKeyPair["publicJwk"],
      });
    }
  } catch (err) {
    console.warn("[cancelScalableDeviceAuth] Revoca non riuscita:", err instanceof Error ? err.message : "errore");
  }
  return { success: true };
});

/**
 * Callable Function to proactively refresh the Scalable Capital session token.
 */
export const refreshScalableSession = onCall(
  async (request: CallableRequest<Record<string, never>>) => {
    const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
    const db = getFirestore();
    await enforceRateLimit(db, userId, "refreshScalableSession", { minIntervalMs: 3000 });

    const configSnap = await readScalableConfig(db, userId);
    if (!configSnap.exists) {
      throw new HttpsError("failed-precondition", "Integrazione Scalable Capital non configurata.");
    }

    const config = configSnap.data();
    if (!config || !config.refreshToken || !config.dpopPrivateKey || !config.dpopPublicKeyJwk) {
      throw new HttpsError("failed-precondition", "Credenziali o refresh token Scalable mancanti.");
    }

    const keyPair: ScalableKeyPair = {
      privateKey: config.dpopPrivateKey as string,
      publicJwk: config.dpopPublicKeyJwk as { kty: string; crv: string; x: string; y: string },
    };

    try {
      await refreshScalableToken(
        config.refreshToken as string,
        keyPair,
        userId,
        db,
        config.apiToken as string | undefined,
        config.idToken as string | undefined,
        config.sessionId as string | undefined,
      );

      return {
        success: true,
        message: "Sessione Scalable Capital rinnovata con successo.",
        refreshedAt: new Date().toISOString(),
      };
    } catch (e: unknown) {
      const refreshErr = e as ScalableRefreshError;
      console.error("[refreshScalableSession] Error refreshing session:", refreshErr);
      if (refreshErr?.isInvalidGrant || refreshErr?.oauthError === "invalid_grant") {
        await markScalableExpiredIfTokenUnchanged(db, userId, config.refreshToken as string | undefined);
        throw new HttpsError(
          "unauthenticated",
          "La sessione con Scalable Capital è scaduta o revocata. È necessario ripetere l'accesso.",
        );
      }
      throw new HttpsError(
        "unavailable",
        sanitizeErrorForClient(e, "Impossibile rinnovare la sessione Scalable. Riprova tra qualche istante."),
      );
    }
  },
);

/**
 * Prova a revocare il refresh token presso Scalable (RFC 7009).
 */
async function revokeScalableToken(token: string, keyPair?: ScalableKeyPair): Promise<boolean> {
  const res = await postScalableOAuthForm(
    SCALABLE_REVOKE_ENDPOINT,
    { token, token_type_hint: "refresh_token", client_id: SCALABLE_CLIENT_ID },
    keyPair,
    10_000,
  );
  return res.ok;
}

/**
 * Revoca best-effort dell'access token attivo via GraphQL (come `sc logout` in scalable-cli).
 */
async function revokeScalableAccessToken(accessToken: string, keyPair: ScalableKeyPair): Promise<void> {
  await executeScalableGraphQL(
    REVOKE_AUTH_ACCESS_TOKEN_MUTATION,
    { input: { accessToken } },
    "revokeAuthAccessToken",
    keyPair,
    accessToken,
  );
}

/**
 * Revoca entrambi i token senza mai lanciare: un fallimento su uno non blocca l'altro.
 * Restituisce true se Scalable ha confermato la revoca del refresh token.
 */
async function revokeScalableCredentials(
  refreshToken: unknown,
  accessToken: unknown,
  keyPair?: ScalableKeyPair,
): Promise<boolean> {
  let revoked = false;
  if (typeof refreshToken === "string" && refreshToken) {
    revoked = await revokeScalableToken(refreshToken, keyPair).catch((err) => {
      console.warn("[Scalable Revoke] Refresh token:", err instanceof Error ? err.message : "errore");
      return false;
    });
  }
  if (typeof accessToken === "string" && accessToken && keyPair && !isDemoToken(accessToken)) {
    await revokeScalableAccessToken(accessToken, keyPair).catch((err) => {
      console.warn("[Scalable Revoke] Access token:", err instanceof Error ? err.message : "errore");
    });
  }
  return revoked;
}

/**
 * Callable Function to disconnect and completely purge Scalable Capital integration configuration.
 */
export const disconnectScalableAccount = onCall(
  async (request: CallableRequest<Record<string, never>>) => {
    const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
    const db = getFirestore();

    let revoked = false;
    try {
      const configSnap = await readScalableConfig(db, userId);
      const config = configSnap.data() || {};
      const keyPair = config.dpopPrivateKey && config.dpopPublicKeyJwk ? {
        privateKey: config.dpopPrivateKey as string,
        publicJwk: config.dpopPublicKeyJwk as ScalableKeyPair["publicJwk"],
      } : undefined;
      revoked = await revokeScalableCredentials(config.refreshToken, config.apiToken, keyPair);
    } catch (revokeErr) {
      console.warn("[disconnectScalableAccount] Revoca non riuscita:", revokeErr instanceof Error ? revokeErr.message : "errore");
    }

    const publicRef = scalablePublicConfigRef(db, userId);
    const privateDocs = await db
      .collection(`portfolios/${userId}/private`)
      .listDocuments()
      .catch(() => []);
    const results = await Promise.allSettled([
      ...privateDocs.map((d) => d.delete()),
      scalableSecretsRef(db, userId).delete(),
      scalablePendingAuthRef(db, userId).delete(),
      db.doc(`portfolios/${userId}/settings/scalable_device_auth_pending`).delete(),
      db.doc(`portfolios/${userId}/settings/scalable_savings_plans`).delete(),
      db.doc(`portfolios/${userId}/settings/scalable_price_alerts`).delete(),
      db.doc(`portfolios/${userId}/settings/scalable_cash_events`).delete(),
      db.doc(`portfolios/${userId}/settings/scalable_watchlist`).delete(),
      db.doc(`portfolios/${userId}/settings/scalable_portfolio_groups`).delete(),
      db.doc(`portfolios/${userId}/settings/scalable_tax_report`).delete(),
      db.doc(`portfolios/${userId}/settings/scalable_quotes`).delete(),
      db.doc(`portfolios/${userId}/settings/scalable_portfolio_chart`).delete(),
      publicRef.get().then((snap) => {
        if (!snap.exists) return;
        const keep = ["interestPlan", "interestRate", "includeCashInTotal"];
        const data = snap.data() || {};
        const preserved: Record<string, unknown> = { enabled: false, status: "disconnected", disconnectedAt: new Date().toISOString() };
        for (const k of keep) if (k in data) preserved[k] = data[k];
        return publicRef.set(preserved);
      }),
    ]);
    const failed = results.filter((r) => r.status === "rejected").length;
    if (failed > 0) {
      throw new HttpsError("internal", "Scollegamento incompleto: riprova tra qualche istante.");
    }

    return {
      success: true,
      revoked,
      message: revoked ?
        "Conto scollegato e accesso revocato presso Scalable." :
        "Conto scollegato. Per revocare l'accesso anche presso Scalable, rimuovilo dalle impostazioni di sicurezza del tuo account Scalable.",
    };
  },
);

/**
 * Recupera la Watchlist Scalable on-demand e aggiorna la cache in Firestore.
 */
export const getScalableWatchlist = onCall(async (request: CallableRequest<ForceRefreshData>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
  const db = getFirestore();
  await enforceRateLimit(db, userId, "getScalableWatchlist", { windowMs: 60_000, maxInWindow: 30 });
  const wlDocRef = db.doc(`portfolios/${userId}/settings/scalable_watchlist`);

  const forceRefresh = request.data?.forceRefresh !== false;
  if (!forceRefresh) {
    const snap = await wlDocRef.get();
    if (snap.exists) {
      const data = snap.data() as { items?: ScalableWatchlistItemPayload[] };
      return { success: true, items: data.items || [] };
    }
  }

  const session = await resolveScalableSessionContext(userId, db);
  if (!session) {
    throw new HttpsError("failed-precondition", "Integrazione Scalable non attiva.");
  }
  try {
    const res = await executeScalableGraphQL(
      BROKER_WATCHLIST_QUERY,
      {
        accountId: session.accountId,
        portfolioId: session.portfolioId,
        includeYearToDate: true,
        quoteSource: "CONSOLIDATED",
      },
      "BrokerWatchlist",
      session.keyPair,
      session.accessToken,
      session.refreshToken,
      userId,
      db,
      session.idToken,
      session.sessionId,
    );
    const items = parseWatchlistFromBrokerData(res.data);
    await wlDocRef.set({ items, updatedAt: new Date().toISOString() }, { merge: true });
    return { success: true, items };
  } catch (e) {
    console.warn("[getScalableWatchlist] Error:", e instanceof Error ? e.message : String(e));
    throw new HttpsError("unavailable", sanitizeErrorForClient(e, "Errore nel recupero della watchlist."));
  }
});

/**
 * Recupera le notizie di Scalable per un ISIN (`securityNews`).
 */
export const getScalableSecurityNews = onCall(
  async (request: CallableRequest<{ isin?: string; locale?: string }>) => {
    const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
    const isin = (request.data?.isin || "").trim().toUpperCase();
    if (!SCALABLE_ISIN_PATTERN.test(isin)) {
      return { news: null };
    }
    const db = getFirestore();
    await enforceRateLimit(db, userId, "getScalableSecurityNews", { windowMs: 60_000, maxInWindow: 30 });
    const session = await resolveScalableSessionContext(userId, db);
    if (!session) {
      return { news: null };
    }
    const rawLocale = (request.data?.locale || "en_DE").trim();
    const locale = /^[a-z]{2}_[A-Z]{2}$/.test(rawLocale) ? rawLocale : "en_DE";

    try {
      const res = await executeScalableGraphQL(
        BROKER_SECURITY_NEWS_QUERY,
        { isin, locale },
        "BrokerSecurityNews",
        session.keyPair,
        session.accessToken,
        session.refreshToken,
        userId,
        db,
        session.idToken,
        session.sessionId,
      );
      const news = res.data?.securityNews;
      if (!news) return { news: null };
      return {
        news: {
          isin: news.isin || isin,
          shortSummary: news.shortNewsSummary || null,
          longSummary: news.longNewsSummary || null,
          lastUpdated: news.lastUpdated?.time || null,
          sources: (news.sources || []).map((s) => ({
            id: s.id || "",
            headline: s.headline || "",
            sourceName: s.sourceName || "",
            publishedAt: s.publicationTime?.time || null,
          })),
        },
      };
    } catch (err) {
      console.warn(`[getScalableSecurityNews] ${isin} skipped:`, err instanceof Error ? err.message : String(err));
      return { news: null };
    }
  },
);

/**
 * Rendimenti mensili, trimestrali e annuali di un titolo. `matrix: null` = Scalable non li ha.
 */
export const getScalablePerformanceMatrix = onCall(async (request: CallableRequest<{ isin?: string }>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
  const isin = String(request.data?.isin || "").trim().toUpperCase();
  if (!SCALABLE_ISIN_PATTERN.test(isin)) {
    throw new HttpsError("invalid-argument", "ISIN non valido.");
  }
  const db = getFirestore();
  await enforceRateLimit(db, userId, "getScalablePerformanceMatrix", { windowMs: 60_000, maxInWindow: 30 });
  try {
    const session = await resolveScalableSessionContext(userId, db);
    if (!session) throw new HttpsError("failed-precondition", "Integrazione Scalable non attiva.");
    const source = await readUserScalableQuoteSource(db, userId);
    const data = await runInSession(
      session, PERFORMANCE_MATRIX_QUERY, { isin, source, granularity: null }, "BrokerPerformanceMatrix", userId, db,
    );
    return { matrix: parsePerformanceMatrix(data, isin) };
  } catch (err) {
    if (err instanceof HttpsError) throw err;
    console.warn(`[getScalablePerformanceMatrix] ${isin}:`, err instanceof Error ? err.message : String(err));
    throw new HttpsError("unavailable", sanitizeErrorForClient(err, "Rendimenti non disponibili in questo momento."));
  }
});

/**
 * Sposta nel documento privato eventuali credenziali rimaste in quello pubblico.
 */
export const secureScalableConfig = onCall(async (request: CallableRequest<Record<string, never>>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
  await readScalableConfig(getFirestore(), userId);
  return { success: true };
});

const SAVINGS_PLAN_FREQ_TO_GRAPHQL: Record<string, string> = {
  monthly: "MONTHLY",
  bimonthly: "BIMONTHLY",
  quarterly: "QUARTERLY",
  semiannually: "SEMIANNUALLY",
  annually: "ANNUALLY",
};

/**
 * Restituisce i costi ex-ante stimati da Scalable per un piano di accumulo (sola lettura).
 */
export const getScalableSavingsPlanCosts = onCall(
  async (
    request: CallableRequest<{ isin?: string; amount?: number; frequency?: string }>,
  ) => {
    const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
    const isin = (request.data?.isin || "").trim().toUpperCase();
    const amount = Number(request.data?.amount || 0);
    if (!SCALABLE_ISIN_PATTERN.test(isin) || !Number.isFinite(amount) || amount <= 0) {
      return { costs: null };
    }
    const db = getFirestore();
    await enforceRateLimit(db, userId, "getScalableSavingsPlanCosts", { windowMs: 60_000, maxInWindow: 30 });
    const session = await resolveScalableSessionContext(userId, db);
    if (!session) {
      return { costs: null };
    }
    const freqKey = String(request.data?.frequency || "monthly").toLowerCase();
    const frequency = SAVINGS_PLAN_FREQ_TO_GRAPHQL[freqKey] || "MONTHLY";

    try {
      const res = await executeScalableGraphQL(
        BROKER_SAVINGS_PLAN_EX_ANTE_COSTS_QUERY,
        {
          accountId: session.accountId,
          portfolioId: session.portfolioId,
          isin,
          frequency,
          amount: amount.toFixed(2),
          venue: "SEIX",
        },
        "BrokerSavingsPlanExAnteCost",
        session.keyPair,
        session.accessToken,
        session.refreshToken,
        userId,
        db,
        session.idToken,
        session.sessionId,
      );
      const raw = res.data?.account?.brokerPortfolio?.savingsPlanExAnteCosts;
      if (!raw) return { costs: null };
      const numOrNull = (v: unknown): number | null => {
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      };
      return {
        costs: {
          entryCostAmount: numOrNull(raw.entryCosts?.total?.amount),
          entryCostPercent: numOrNull(raw.entryCosts?.total?.percentage),
          ongoingProductPercent: numOrNull(raw.ongoingCosts?.productCosts?.percentage),
          ongoingServicePercent: numOrNull(raw.ongoingCosts?.serviceCosts?.percentage),
          ongoingTotalPercent: numOrNull(raw.ongoingCosts?.total?.percentage),
          exitCostAmount: numOrNull(raw.exitCosts?.total?.amount),
          fiveYearsCostAmount: numOrNull(raw.fiveYearsCosts?.amount),
          fiveYearsCostPercent: numOrNull(raw.fiveYearsCosts?.percentage),
        },
      };
    } catch (err) {
      console.warn(
        `[getScalableSavingsPlanCosts] ${isin} skipped:`,
        err instanceof Error ? err.message : String(err),
      );
      return { costs: null };
    }
  },
);

/**
 * Elimina definitivamente tutti i dati Firestore dell'utente (incluso /private),
 * revoca best-effort eventuali token Scalable attivi e rimuove l'account Firebase Auth.
 */
export const deleteUserAccount = onCall(
  async (request: CallableRequest<{ confirm?: string }>) => {
    const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
    if (request.data?.confirm !== "DELETE") {
      throw new HttpsError("invalid-argument", "Conferma richiesta non valida.");
    }
    const db = getFirestore();
    try {
      const configSnap = await readScalableConfig(db, userId);
      const config = configSnap.data() || {};
      const keyPair = config.dpopPrivateKey && config.dpopPublicKeyJwk ? {
        privateKey: config.dpopPrivateKey as string,
        publicJwk: config.dpopPublicKeyJwk as ScalableKeyPair["publicJwk"],
      } : undefined;
      await revokeScalableCredentials(config.refreshToken, config.apiToken, keyPair);
    } catch {
      // Best-effort revocation before purging all user documents
    }

    await db.recursiveDelete(db.doc(`portfolios/${userId}`));
    await getAuth().deleteUser(userId);
    return { success: true };
  },
);
