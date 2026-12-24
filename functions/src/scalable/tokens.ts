import * as crypto from "crypto";
import {
  SCALABLE_CLIENT_ID,
  SCALABLE_ISSUER,
  SCALABLE_AUDIENCE,
  SCALABLE_USER_AGENT,
  fetchWithTimeout,
} from "./config.js";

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
export function extractPersonIdFromToken(token: string, idToken?: string): string | null {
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
export function extractSessionIdFromToken(token?: string, idToken?: string): string | null {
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
export function isTokenExpiredOrExpiringSoon(token: string, skewSeconds = 60): boolean {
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
export function isScalableAuthError(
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
