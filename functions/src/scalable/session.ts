import { FieldValue, Firestore } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import {
  SCALABLE_SECRET_KEYS,
  decryptSecretFields,
  encryptSecretFields,
  scalablePublicConfigRef,
  scalableSecretsRef,
  splitScalableConfig,
} from "../scalableVault.js";
import { sleep } from "./config.js";
import { isTokenExpiredOrExpiringSoon } from "./tokens.js";

/**
 * Segna la sessione come "expired" solo se nel frattempo un'altra richiesta parallela
 * non ha già ruotato con successo il refreshToken in Firestore.
 */
export async function markScalableExpiredIfTokenUnchanged(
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
export async function acquireRefreshLock(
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

export async function releaseRefreshLock(db: Firestore, userId: string): Promise<void> {
  await scalableSecretsRef(db, userId)
    // update (non set): dopo uno scollegamento il documento non va ricreato
    .update({ refreshLockUntil: FieldValue.delete() })
    .catch(() => {});
}

/**
 * Evita esecuzioni simultanee di syncScalablePortfolio sullo stesso utente (autoSync + click manuale).
 */
export async function acquireSyncLock(db: Firestore, userId: string): Promise<void> {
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

export async function releaseSyncLock(db: Firestore, userId: string): Promise<void> {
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
