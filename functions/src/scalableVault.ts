import * as crypto from "crypto";
import { FieldValue, Firestore } from "firebase-admin/firestore";

const ENC_PREFIX = "enc:v1:";

export const SCALABLE_SECRET_KEYS = [
  "apiToken",
  "refreshToken",
  "idToken",
  "sessionId",
  "dpopPrivateKey",
  "dpopPublicKeyJwk",
] as const;

export const PENDING_AUTH_SECRET_KEYS = [
  "deviceCode",
  "dpopPrivateKey",
  "accessToken",
  "refreshToken",
  "idToken",
] as const;

export const scalablePublicConfigRef = (db: Firestore, userId: string) =>
  db.doc(`portfolios/${userId}/settings/integration_scalable`);

export const scalableSecretsRef = (db: Firestore, userId: string) =>
  db.doc(`portfolios/${userId}/private/integration_scalable`);

export const scalablePendingAuthRef = (db: Firestore, userId: string) =>
  db.doc(`portfolios/${userId}/private/scalable_device_auth_pending`);

export const isSecretValuePresent = (value: unknown): boolean =>
  value !== null && value !== undefined && value !== "" && !(value instanceof FieldValue);

let cachedKey: Buffer | null | undefined;

export function resetSecretsKeyCacheForTest(): void {
  cachedKey = undefined;
}

function getSecretsEncryptionKey(): Buffer | null {
  if (cachedKey !== undefined) return cachedKey;
  const raw = (process.env.SCALABLE_SECRETS_KEY || "").trim();
  if (!raw) {
    cachedKey = null;
    return null;
  }
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    cachedKey = Buffer.from(raw, "hex");
    return cachedKey;
  }
  const b64 = Buffer.from(raw, "base64");
  if (b64.length === 32) {
    cachedKey = b64;
    return cachedKey;
  }
  throw new Error("SCALABLE_SECRETS_KEY deve essere una chiave a 32 byte (64 caratteri hex o base64).");
}

export function encryptSecretString(plaintext: string): string {
  if (plaintext.startsWith(ENC_PREFIX)) return plaintext;
  const key = getSecretsEncryptionKey();
  if (!key) {
    if (process.env.FUNCTIONS_EMULATOR !== "true" && process.env.ALLOW_PLAINTEXT_SECRETS !== "true") {
      throw new Error("SCALABLE_SECRETS_KEY mancante in produzione: salvataggio credenziali in chiaro bloccato.");
    }
    return plaintext;
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString("base64url")}:${tag.toString("base64url")}:${encrypted.toString("base64url")}`;
}

export function decryptSecretString(value: string): string {
  if (!value.startsWith(ENC_PREFIX)) return value;
  const key = getSecretsEncryptionKey();
  if (!key) {
    throw new Error("SCALABLE_SECRETS_KEY mancante: impossibile decifrare le credenziali Scalable.");
  }
  const parts = value.slice(ENC_PREFIX.length).split(":");
  if (parts.length !== 3) {
    throw new Error("Formato credenziale cifrata non valido.");
  }
  const [ivB64, tagB64, dataB64] = parts;
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64url"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64url")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

export function encryptSecretFields(
  data: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...data };
  for (const key of keys) {
    const val = out[key];
    if (typeof val === "string" && val.length > 0) {
      out[key] = encryptSecretString(val);
    }
  }
  return out;
}

export function decryptSecretFields(
  data: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...data };
  for (const key of keys) {
    const val = out[key];
    if (typeof val === "string" && val.startsWith(ENC_PREFIX)) {
      out[key] = decryptSecretString(val);
    }
  }
  return out;
}

/**
 * Divide i campi tra documento pubblico e privato. Nel pubblico restano solo
 * i flag hasApiToken / hasRefreshToken, utili alla UI.
 */
export function splitScalableConfig(data: Record<string, unknown>): {
  publicData: Record<string, unknown>;
  secretData: Record<string, unknown>;
} {
  const publicData: Record<string, unknown> = {};
  const secretData: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    if ((SCALABLE_SECRET_KEYS as readonly string[]).includes(key)) {
      secretData[key] = value;
    } else {
      publicData[key] = value;
    }
  }
  if ("apiToken" in secretData) publicData.hasApiToken = isSecretValuePresent(secretData.apiToken);
  if ("refreshToken" in secretData) publicData.hasRefreshToken = isSecretValuePresent(secretData.refreshToken);
  return { publicData, secretData };
}

/**
 * Scrive la configurazione Scalable separando e cifrando i segreti (se SCALABLE_SECRETS_KEY è configurata).
 */
export async function writeScalableConfig(
  db: Firestore,
  userId: string,
  data: Record<string, unknown>,
  mode: "merge" | "update" = "merge",
): Promise<void> {
  const { publicData, secretData } = splitScalableConfig(data);
  const publicRef = scalablePublicConfigRef(db, userId);
  if (mode === "update") {
    if (Object.keys(publicData).length > 0) await publicRef.update(publicData);
  } else {
    await publicRef.set(publicData, { merge: true });
  }
  if (Object.keys(secretData).length > 0) {
    const encryptedSecrets = encryptSecretFields(secretData, SCALABLE_SECRET_KEYS);
    await scalableSecretsRef(db, userId).set(encryptedSecrets, { merge: true });
  }
}

/**
 * Legge configurazione pubblica + segreti decifrati, con la stessa forma di un DocumentSnapshot.
 * Migra in automatico eventuali segreti rimasti nel documento pubblico.
 */
export async function readScalableConfig(
  db: Firestore,
  userId: string,
): Promise<{ exists: boolean; data: () => Record<string, unknown> | undefined }> {
  const [publicSnap, secretSnap] = await Promise.all([
    scalablePublicConfigRef(db, userId).get(),
    scalableSecretsRef(db, userId).get(),
  ]);
  if (!publicSnap.exists) {
    return { exists: false, data: () => undefined };
  }
  const publicData = publicSnap.data() || {};
  const rawSecretData = secretSnap.data() || {};
  const secretData = decryptSecretFields(rawSecretData, SCALABLE_SECRET_KEYS);

  const legacySecrets: Record<string, unknown> = {};
  for (const key of SCALABLE_SECRET_KEYS) {
    if (key in publicData) legacySecrets[key] = publicData[key];
  }
  if (Object.keys(legacySecrets).length > 0) {
    const migrated = { ...decryptSecretFields(legacySecrets, SCALABLE_SECRET_KEYS), ...secretData };
    const cleanup: Record<string, unknown> = {
      hasApiToken: isSecretValuePresent(migrated.apiToken),
      hasRefreshToken: isSecretValuePresent(migrated.refreshToken),
    };
    for (const key of Object.keys(legacySecrets)) cleanup[key] = FieldValue.delete();
    try {
      await scalableSecretsRef(db, userId).set(
        encryptSecretFields(migrated, SCALABLE_SECRET_KEYS),
        { merge: true },
      );
      await scalablePublicConfigRef(db, userId).update(cleanup);
      console.log("[Scalable Secrets] Migrated credentials to private document.");
    } catch (migrationErr) {
      console.error("[Scalable Secrets] Migration failed:", migrationErr);
    }
    const merged = { ...publicData, ...migrated };
    return { exists: true, data: () => merged };
  }

  const merged = { ...publicData, ...secretData };
  return { exists: true, data: () => merged };
}
