import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as crypto from "crypto";
import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { cancelDeviceAuthForUser, pollDeviceAuthForUser } from "../src/scalable/deviceAuth.js";
import { refreshScalableToken } from "../src/scalableMcp.js";

const ISSUER = "https://secure.scalable.capital";
const PUBLIC_DOC = "portfolios/u1/settings/integration_scalable";
const SECRET_DOC = "portfolios/u1/private/integration_scalable";
const PENDING_DOC = "portfolios/u1/private/scalable_device_auth_pending";
const STARTED = "2026-03-01T10:00:00.000Z";

type Doc = Record<string, unknown>;

function fakeDb(initial: Record<string, Doc>) {
  const store = new Map<string, Doc>(Object.entries(initial));
  const write = (path: string, data: Doc, merge: boolean) => {
    const next: Doc = merge ? { ...(store.get(path) || {}) } : {};
    for (const [k, v] of Object.entries(data)) {
      if (v instanceof FieldValue) delete next[k];
      else next[k] = v;
    }
    store.set(path, next);
  };
  const ref = (path: string) => ({
    path,
    // Come in Firestore, lo snapshot resta quello letto anche se poi il documento cambia
    get: async () => {
      const data = store.get(path);
      return { exists: data !== undefined, data: () => data };
    },
    set: async (data: Doc, opts?: { merge?: boolean }) => write(path, data, Boolean(opts?.merge)),
    update: async (data: Doc) => {
      if (!store.has(path)) throw new Error("NOT_FOUND");
      write(path, data, true);
    },
    delete: async () => void store.delete(path),
  });
  type Ref = ReturnType<typeof ref>;
  const db = {
    doc: ref,
    runTransaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        get: (r: Ref) => r.get(),
        set: (r: Ref, data: Doc, opts?: { merge?: boolean }) => write(r.path, data, Boolean(opts?.merge)),
        update: (r: Ref, data: Doc) => write(r.path, data, true),
      }),
  } as unknown as Firestore;
  return { db, store };
}

const ec = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const privateKey = ec.privateKey.export({ format: "pem", type: "pkcs8" }) as string;
const jwk = ec.publicKey.export({ format: "jwk" });
const publicJwk = { kty: jwk.kty!, crv: jwk.crv!, x: jwk.x!, y: jwk.y! };
const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const rsaJwk = rsa.publicKey.export({ format: "jwk" });

function accessToken(): string {
  const now = Math.floor(Date.now() / 1000);
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const input = `${enc({ alg: "RS256", kid: "k1" })}.${enc({
    iss: `${ISSUER}/`, aud: "https://de.scalable.capital/api-gateway", exp: now + 3600, iat: now,
    person_id: "person-1", jti: crypto.randomUUID(),
  })}`;
  return `${input}.${crypto.sign("RSA-SHA256", Buffer.from(input), rsa.privateKey).toString("base64url")}`;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Risponde a token, revoca, JWKS e verifica 2FA; `revoked` raccoglie i refresh token revocati. */
function mockScalable(twoFa: boolean, onToken?: () => void) {
  const revoked: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith("/oauth/token")) {
      onToken?.();
      return json({ access_token: accessToken(), refresh_token: "new-refresh", expires_in: 3600 });
    }
    if (u.endsWith("/oauth/revoke")) {
      revoked.push(new URLSearchParams(String(init?.body)).get("token")!);
      return json({});
    }
    if (u.endsWith("/.well-known/openid-configuration")) {
      return json({ issuer: `${ISSUER}/`, jwks_uri: `${ISSUER}/.well-known/jwks.json` });
    }
    if (u.endsWith("/jwks.json")) {
      return json({ keys: [{ kid: "k1", kty: "RSA", use: "sig", alg: "RS256", n: rsaJwk.n, e: rsaJwk.e }] });
    }
    const { operationName } = JSON.parse(String(init?.body || "{}")) as { operationName?: string };
    const data: Record<string, unknown> = {
      Is2faOnLoginEnabled: { is2faOnLoginEnabled: { enabled: twoFa, hasApprovedSession: false } },
      Start2faOnLogin: { start2faOnLogin: { mfaSessionId: "mfa-1" } },
      Validate2faOnLogin: { validate2faOnLogin: { status: "SUCCESS" } },
    };
    return json({ data: data[operationName || ""] ?? {} });
  }) as typeof fetch;
  return revoked;
}

const realFetch = globalThis.fetch;
const realEmulator = process.env.FUNCTIONS_EMULATOR;
beforeEach(() => {
  process.env.FUNCTIONS_EMULATOR = "true";
});
afterEach(() => {
  globalThis.fetch = realFetch;
  if (realEmulator === undefined) delete process.env.FUNCTIONS_EMULATOR;
  else process.env.FUNCTIONS_EMULATOR = realEmulator;
});

const pending = (extra: Doc = {}) => ({
  deviceCode: "device", userCode: "ABCD", dpopPrivateKey: privateKey, dpopPublicKeyJwk: publicJwk,
  expiresAt: new Date(Date.now() + 600_000).toISOString(), createdAt: new Date().toISOString(), ...extra,
});
const connected = (status = "connected") => ({
  [PUBLIC_DOC]: { enabled: true, status, sessionStartedAt: STARTED },
  [SECRET_DOC]: { apiToken: "old-access", refreshToken: "old-refresh" },
  [PENDING_DOC]: pending(),
});

test("login: sessionStartedAt è l'emissione dei token, anche se la conferma 2FA arriva dopo", async () => {
  const { db, store } = fakeDb({ [PENDING_DOC]: pending() });
  mockScalable(true);
  const before = Date.now();
  assert.equal((await pollDeviceAuthForUser(db, "u1")).status, "2fa_pending");
  const issued = store.get(PENDING_DOC)!.tokensIssuedAt as string;
  assert.ok(Date.parse(issued) >= before);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await pollDeviceAuthForUser(db, "u1")).status, "authorized");
  assert.equal(store.get(PUBLIC_DOC)!.sessionStartedAt, issued);
});

test("ricollegamento da conto collegato: nuova sessione senza revocare la precedente", async () => {
  const { db, store } = fakeDb(connected());
  const revoked = mockScalable(false);
  assert.equal((await pollDeviceAuthForUser(db, "u1")).status, "authorized");
  assert.equal(store.get(SECRET_DOC)!.refreshToken, "new-refresh");
  assert.notEqual(store.get(PUBLIC_DOC)!.sessionStartedAt, STARTED);
  assert.deepEqual(revoked, []);
});

test("ricollegandosi resta la scelta sulla sincronizzazione all'apertura; al primo accesso è attiva", async () => {
  for (const [previous, expected] of [[false, false], [true, true], [undefined, true]] as const) {
    const docs = connected("expired");
    const { db, store } = fakeDb({
      ...docs,
      [PUBLIC_DOC]: { ...docs[PUBLIC_DOC], ...(previous === undefined ? {} : { autoSync: previous }) },
    });
    mockScalable(false);
    assert.equal((await pollDeviceAuthForUser(db, "u1")).status, "authorized");
    assert.equal(store.get(PUBLIC_DOC)!.autoSync, expected);
  }
});

test("annullare un collegamento lascia intatta la sessione attiva; senza sessione i token si revocano", async () => {
  for (const [status, expected] of [["connected", []], ["expired", ["new-refresh"]]] as const) {
    const { db, store } = fakeDb(connected(status));
    const revoked = mockScalable(true);
    await pollDeviceAuthForUser(db, "u1");
    await cancelDeviceAuthForUser(db, "u1");
    assert.deepEqual(revoked, expected, status);
    assert.equal(store.has(PENDING_DOC), false);
    assert.equal(store.get(PUBLIC_DOC)!.status, status);
    assert.equal(store.get(PUBLIC_DOC)!.sessionStartedAt, STARTED);
    assert.equal(store.get(SECRET_DOC)!.refreshToken, "old-refresh");
  }
});

test("un rinnovo della vecchia sessione non sovrascrive quella nuova e non revoca nulla", async () => {
  const { db, store } = fakeDb(connected());
  const revoked = mockScalable(false, () => {
    store.set(SECRET_DOC, { apiToken: "relogin-access", refreshToken: "relogin-refresh" });
  });
  await assert.rejects(() => refreshScalableToken("old-refresh", { privateKey, publicJwk }, "u1", db), /sostituita/);
  assert.equal(store.get(SECRET_DOC)!.refreshToken, "relogin-refresh");
  assert.equal(store.get(SECRET_DOC)!.apiToken, "relogin-access");
  assert.deepEqual(revoked, []);
});

test("il rinnovo del token non cambia sessionStartedAt", async () => {
  const { db, store } = fakeDb(connected());
  mockScalable(false);
  await refreshScalableToken("old-refresh", { privateKey, publicJwk }, "u1", db);
  assert.equal(store.get(SECRET_DOC)!.refreshToken, "new-refresh");
  assert.equal(store.get(PUBLIC_DOC)!.sessionStartedAt, STARTED);
});
