import { FieldValue } from "firebase-admin/firestore";
import { REVOKE_AUTH_ACCESS_TOKEN_MUTATION, ScalableGraphQLResponseData } from "../scalableQueries.js";
import {
  SCALABLE_GRAPHQL_ENDPOINT,
  SCALABLE_CLIENT_ID,
  SCALABLE_TOKEN_ENDPOINT,
  SCALABLE_REVOKE_ENDPOINT,
  SCALABLE_USER_AGENT,
  isDemoToken,
  fetchWithTimeout,
} from "./config.js";
import { ScalableKeyPair, ScalableRefreshError } from "./types.js";
import { createDpopProof, postScalableOAuthForm } from "./oauth.js";
import {
  verifyScalableAccessToken,
  extractPersonIdFromToken,
  extractSessionIdFromToken,
  isTokenExpiredOrExpiringSoon,
  isScalableAuthError,
} from "./tokens.js";
import { scalableSecretsRef } from "../scalableVault.js";
import { acquireRefreshLock, releaseRefreshLock, persistRotatedSession } from "./session.js";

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
        // Ricollegato nel frattempo: resta la nuova sessione, e revocare la vecchia potrebbe chiudere anche quella
        if ((await scalableSecretsRef(db, userId).get()).data()?.refreshToken) {
          throw new Error("Sessione Scalable sostituita da un nuovo accesso: riprova.");
        }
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
export async function executeScalableGraphQL(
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
export async function revokeScalableCredentials(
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
