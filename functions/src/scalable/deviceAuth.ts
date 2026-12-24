import { getFirestore, FieldValue, Firestore } from "firebase-admin/firestore";
import { onCall, HttpsError, CallableRequest } from "firebase-functions/v2/https";
import * as crypto from "crypto";
import { assertAuthorizedRequest, enforceRateLimit } from "../authGuard.js";
import {
  PENDING_AUTH_SECRET_KEYS,
  decryptSecretFields,
  encryptSecretFields,
  scalablePendingAuthRef,
  scalablePublicConfigRef,
  writeScalableConfig,
} from "../scalableVault.js";
import {
  IS_2FA_ON_LOGIN_ENABLED_QUERY,
  START_2FA_ON_LOGIN_MUTATION,
  VALIDATE_2FA_ON_LOGIN_MUTATION,
} from "../scalableQueries.js";
import {
  DEFAULT_SCALABLE_MCP_URL,
  SCALABLE_CLIENT_ID,
  SCALABLE_ISSUER,
  SCALABLE_AUDIENCE,
  SCALABLE_TOKEN_ENDPOINT,
} from "./config.js";
import { ScalableKeyPair } from "./types.js";
import { postScalableOAuthForm } from "./oauth.js";
import { verifyScalableAccessToken, extractPersonIdFromToken, extractSessionIdFromToken } from "./tokens.js";
import { executeScalableGraphQL, revokeScalableCredentials } from "./client.js";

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
 * Revoca i token di un collegamento abbandonato. Con una sessione già attiva non revoca: l'emittente
 * potrebbe invalidare l'intera autorizzazione e chiudere anche quella in uso.
 */
async function revokeUnusedLogin(
  db: Firestore,
  userId: string,
  refreshToken: unknown,
  accessToken: unknown,
  keyPair: ScalableKeyPair,
): Promise<void> {
  const current = (await scalablePublicConfigRef(db, userId).get()).data();
  if (current?.enabled === true && current.status === "connected") return;
  await revokeScalableCredentials(refreshToken, accessToken, keyPair);
}

export async function pollDeviceAuthForUser(db: Firestore, userId: string) {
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
    tokensIssuedAt?: string;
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
    await revokeUnusedLogin(db, userId, pending.refreshToken, pending.accessToken, keyPair);
    return { status: "expired", message: "Codice sessione scaduto. Riprova." };
  }

  // "Annulla" (o un nuovo collegamento) può arrivare mentre questa richiesta è in volo
  const isStillPending = async () => {
    const snap = await pendingDocRef.get();
    return snap.exists && snap.data()?.createdAt === pending.createdAt;
  };
  const abandonLogin = async (accessToken?: string | null, refreshToken?: string | null) => {
    await revokeUnusedLogin(db, userId, refreshToken, accessToken, keyPair);
    return { status: "not_found", message: "Collegamento annullato." };
  };

  const persistCompletedLogin = async (
    accessToken: string,
    refreshToken: string | undefined | null,
    idToken: string | undefined | null,
    expiresIn: number | undefined,
    // Il limite di 7 giorni decorre dall'emissione dei token, non dalla conferma 2FA
    issuedAt = pending.tokensIssuedAt || pending.createdAt,
  ) => {
    if (!(await isStillPending())) return abandonLogin(accessToken, refreshToken);
    const expiresAt = expiresIn ?
      new Date(Date.now() + expiresIn * 1000).toISOString() :
      undefined;
    const extractedSessionId = extractSessionIdFromToken(accessToken, idToken || undefined);
    const previous = (await scalablePublicConfigRef(db, userId).get()).data();
    // I token precedenti non si revocano: l'emittente potrebbe invalidare anche quelli appena emessi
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
        sessionStartedAt: issuedAt || new Date().toISOString(),
        dpopPrivateKey: pending.dpopPrivateKey,
        dpopPublicKeyJwk: pending.dpopPublicKeyJwk,
        serverUrl: DEFAULT_SCALABLE_MCP_URL,
        status: "connected",
        readOnly: true,
        // Ricollegandosi resta la scelta dell'utente
        autoSync: typeof previous?.autoSync === "boolean" ? previous.autoSync : true,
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
      await revokeUnusedLogin(db, userId, pending.refreshToken, pending.accessToken, keyPair);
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
    const tokensIssuedAt = new Date().toISOString();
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
          tokensIssuedAt,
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
        tokensIssuedAt,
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
}

/**
 * Callable Function to poll Scalable Capital for device code authorization.
 */
export const pollScalableDeviceAuth = onCall(async (request: CallableRequest<Record<string, never>>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
  const db = getFirestore();
  await enforceRateLimit(db, userId, "pollScalableDeviceAuth", { minIntervalMs: 800 });
  return pollDeviceAuthForUser(db, userId);
});

export async function cancelDeviceAuthForUser(db: Firestore, userId: string) {
  const pendingRef = scalablePendingAuthRef(db, userId);
  const snap = await pendingRef.get();
  await pendingRef.delete();
  // Se il codice era già stato confermato (es. attesa 2FA) i token esistono: vanno revocati
  try {
    const pending = decryptSecretFields(snap.data() || {}, PENDING_AUTH_SECRET_KEYS);
    if (pending.accessToken && pending.dpopPrivateKey && pending.dpopPublicKeyJwk) {
      await revokeUnusedLogin(db, userId, pending.refreshToken, pending.accessToken, {
        privateKey: pending.dpopPrivateKey as string,
        publicJwk: pending.dpopPublicKeyJwk as ScalableKeyPair["publicJwk"],
      });
    }
  } catch (err) {
    console.warn("[cancelScalableDeviceAuth] Revoca non riuscita:", err instanceof Error ? err.message : "errore");
  }
  return { success: true };
}

/**
 * Pulisce lo stato pending di autorizzazione su annullamento lato client.
 */
export const cancelScalableDeviceAuth = onCall(async (request: CallableRequest<Record<string, never>>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
  return cancelDeviceAuthForUser(getFirestore(), userId);
});
