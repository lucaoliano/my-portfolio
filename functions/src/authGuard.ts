import { Firestore } from "firebase-admin/firestore";
import { CallableRequest, HttpsError } from "firebase-functions/v2/https";

const parseCsvEnv = (value: string | undefined): Set<string> =>
  new Set(
    (value || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );

/**
 * Verifica autenticazione Firebase, opzionale App Check (ENFORCE_APP_CHECK=true)
 * e opzionale allowlist utenti (ALLOWED_USER_UIDS / ALLOWED_USER_EMAILS).
 */
export function assertAuthorizedRequest(
  request: CallableRequest<unknown>,
  unauthenticatedMessage = "Devi essere autenticato.",
): string {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", unauthenticatedMessage);
  }

  const isEmulator = process.env.FUNCTIONS_EMULATOR === "true";
  if (!isEmulator && process.env.ENFORCE_APP_CHECK === "true" && !request.app) {
    throw new HttpsError("failed-precondition", "Verifica App Check mancante o non valida.");
  }

  const allowedUids = parseCsvEnv(process.env.ALLOWED_USER_UIDS);
  const allowedEmails = new Set(
    Array.from(parseCsvEnv(process.env.ALLOWED_USER_EMAILS)).map((e) => e.toLowerCase()),
  );

  if (allowedUids.size > 0 || allowedEmails.size > 0) {
    const uidOk = allowedUids.has(request.auth.uid);
    const email = typeof request.auth.token.email === "string" ? request.auth.token.email.toLowerCase() : "";
    const emailVerified = request.auth.token.email_verified === true;
    const emailOk = Boolean(email && emailVerified && allowedEmails.has(email));
    if (!uidOk && !emailOk) {
      throw new HttpsError("permission-denied", "Account non autorizzato.");
    }
  }

  return request.auth.uid;
}

/**
 * Limita la frequenza delle richieste sensibili per utente usando Firestore.
 */
export async function enforceRateLimit(
  db: Firestore,
  userId: string,
  action: string,
  options: { minIntervalMs?: number; windowMs?: number; maxInWindow?: number },
): Promise<void> {
  const safeAction = action.replace(/[^a-zA-Z0-9_-]/g, "_");
  const ref = db.doc(`portfolios/${userId}/private/rate_limit_${safeAction}`);
  const now = Date.now();
  const minIntervalMs = options.minIntervalMs ?? 0;
  const windowMs = options.windowMs ?? 60_000;
  const maxInWindow = options.maxInWindow ?? 0;

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const entry = (snap.data() || {}) as { lastAt?: number; hits?: number[] };
    const lastAt = Number(entry.lastAt || 0);
    if (minIntervalMs > 0 && now - lastAt < minIntervalMs) {
      throw new HttpsError("resource-exhausted", "Troppe richieste ravvicinate. Riprova tra qualche secondo.");
    }
    const recentHits = Array.isArray(entry.hits) ?
      entry.hits.filter((t) => typeof t === "number" && now - t < windowMs) :
      [];
    if (maxInWindow > 0 && recentHits.length >= maxInWindow) {
      throw new HttpsError("resource-exhausted", "Hai superato il limite temporaneo di richieste. Riprova tra un minuto.");
    }
    recentHits.push(now);
    tx.set(ref, { lastAt: now, hits: recentHits, updatedAt: now });
  });
}
