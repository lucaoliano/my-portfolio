import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as crypto from "crypto";
import { FieldValue, type Firestore } from "firebase-admin/firestore";
import {
  fetchScalablePortfolioViaGraphQL,
  persistRotatedSession,
  personalIds,
  refreshScalableToken,
} from "../src/scalableMcp.js";

const ISSUER = "https://secure.scalable.capital";
const PUBLIC_DOC = "portfolios/u1/settings/integration_scalable";
const SECRET_DOC = "portfolios/u1/private/integration_scalable";

type Doc = Record<string, unknown>;

/** Firestore minimo in memoria: quanto basta a rinnovo e sincronizzazione. */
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
    get: async () => ({ exists: store.has(path), data: () => store.get(path) }),
    set: async (data: Doc, opts?: { merge?: boolean }) => write(path, data, Boolean(opts?.merge)),
    update: async (data: Doc) => {
      if (!store.has(path)) throw new Error("NOT_FOUND");
      write(path, data, true);
    },
  });
  type Ref = ReturnType<typeof ref>;
  const db = {
    doc: ref,
    collection: () => ({ where: () => ({ get: async () => ({ forEach: () => undefined }) }) }),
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
const ecJwk = ec.publicKey.export({ format: "jwk" });
const keyPair = {
  privateKey: ec.privateKey.export({ format: "pem", type: "pkcs8" }) as string,
  publicJwk: { kty: ecJwk.kty!, crv: ecJwk.crv!, x: ecJwk.x!, y: ecJwk.y! },
};

const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const rsaJwk = rsa.publicKey.export({ format: "jwk" });

function accessToken(expiresInSec: number): string {
  const now = Math.floor(Date.now() / 1000);
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const input = `${enc({ alg: "RS256", kid: "k1" })}.${enc({
    iss: `${ISSUER}/`,
    aud: "https://de.scalable.capital/api-gateway",
    exp: now + expiresInSec,
    iat: now,
    person_id: "person-1",
    jti: crypto.randomUUID(),
  })}`;
  return `${input}.${crypto.sign("RSA-SHA256", Buffer.from(input), rsa.privateKey).toString("base64url")}`;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

const realFetch = globalThis.fetch;
const realEmulator = process.env.FUNCTIONS_EMULATOR;
const mockFetch = (handler: (url: string, init: RequestInit) => Response | Promise<Response>) => {
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) =>
    handler(String(url), init || {})) as typeof fetch;
};
const jwksRoutes = (url: string): Response | null => {
  if (url.endsWith("/.well-known/openid-configuration")) {
    return json({ issuer: `${ISSUER}/`, jwks_uri: `${ISSUER}/.well-known/jwks.json` });
  }
  if (url.endsWith("/jwks.json")) {
    return json({ keys: [{ kid: "k1", kty: "RSA", use: "sig", alg: "RS256", n: rsaJwk.n, e: rsaJwk.e }] });
  }
  return null;
};

beforeEach(() => {
  process.env.FUNCTIONS_EMULATOR = "true";
});
afterEach(() => {
  globalThis.fetch = realFetch;
  if (realEmulator === undefined) delete process.env.FUNCTIONS_EMULATOR;
  else process.env.FUNCTIONS_EMULATOR = realEmulator;
});

const session = () => ({
  [PUBLIC_DOC]: { enabled: true, status: "connected" },
  [SECRET_DOC]: { apiToken: accessToken(-10), refreshToken: "old-refresh" },
});

// Deve restare il primo test che verifica un token: la cache JWKS del modulo è ancora vuota.
test("refresh: il refresh token ruotato è salvato anche se il JWKS non risponde", async () => {
  const { db, store } = fakeDb(session());
  const oldAccess = store.get(SECRET_DOC)!.apiToken as string;
  mockFetch((url) =>
    url.endsWith("/oauth/token") ?
      json({ access_token: accessToken(3600), refresh_token: "new-refresh" }) :
      json({}, 503));
  await assert.rejects(() => refreshScalableToken("old-refresh", keyPair, "u1", db, oldAccess), /JWKS/);
  assert.equal(store.get(SECRET_DOC)!.refreshToken, "new-refresh");
  assert.equal(store.get(SECRET_DOC)!.apiToken, oldAccess, "l'access token non verificato non va salvato");
  assert.equal("refreshLockUntil" in store.get(SECRET_DOC)!, false);
});

test("refresh: riuscito salva entrambi i token; nonce richiesto una sola volta", async () => {
  const { db, store } = fakeDb(session());
  let calls = 0;
  mockFetch((url) => {
    if (!url.endsWith("/oauth/token")) return jwksRoutes(url)!;
    calls++;
    return calls === 1 ?
      json({ error: "use_dpop_nonce" }, 400, { "DPoP-Nonce": "n1" }) :
      json({ access_token: accessToken(3600), refresh_token: "new-refresh", expires_in: 3600 });
  });
  const res = await refreshScalableToken("old-refresh", keyPair, "u1", db, store.get(SECRET_DOC)!.apiToken as string);
  assert.equal(calls, 2);
  assert.equal(store.get(SECRET_DOC)!.refreshToken, "new-refresh");
  assert.equal(store.get(SECRET_DOC)!.apiToken, res.accessToken);
});

test("refresh: invalid_grant con header nonce non viene rigiocato", async () => {
  const { db, store } = fakeDb(session());
  let calls = 0;
  mockFetch(() => {
    calls++;
    return json({ error: "invalid_grant" }, 400, { "DPoP-Nonce": "n1" });
  });
  await assert.rejects(
    () => refreshScalableToken("old-refresh", keyPair, "u1", db, store.get(SECRET_DOC)!.apiToken as string),
    (e: { isInvalidGrant?: boolean }) => e.isInvalidGrant === true,
  );
  assert.equal(calls, 1);
});

test("refresh: uno scollegamento concorrente non viene annullato e i nuovi token sono revocati", async () => {
  const { db, store } = fakeDb(session());
  const revoked: string[] = [];
  mockFetch(async (url, init) => {
    if (url.endsWith("/oauth/token")) {
      store.delete(SECRET_DOC);
      store.set(PUBLIC_DOC, { enabled: false, status: "disconnected" });
      return json({ access_token: accessToken(3600), refresh_token: "new-refresh" });
    }
    if (url.endsWith("/oauth/revoke")) {
      revoked.push(new URLSearchParams(String(init.body)).get("token")!);
      return json({});
    }
    return json({ data: { revokeAuthAccessToken: true } });
  });
  await assert.rejects(
    () => refreshScalableToken("old-refresh", keyPair, "u1", db, accessToken(-10)),
    /scollegato/,
  );
  assert.deepEqual(revoked, ["new-refresh"]);
  assert.equal(store.has(SECRET_DOC), false);
  assert.equal(store.get(PUBLIC_DOC)!.status, "disconnected");
});

test("refresh: i redirect sono rifiutati senza inoltrare le credenziali", async () => {
  const { db } = fakeDb(session());
  let calls = 0;
  mockFetch((_url, init) => {
    calls++;
    assert.equal(init.redirect, "manual");
    return new Response(null, { status: 307, headers: { "location": "https://evil.example/", "DPoP-Nonce": "n1" } });
  });
  await assert.rejects(() => refreshScalableToken("old-refresh", keyPair, "u1", db), /redirect rifiutato/);
  assert.equal(calls, 1);
});

test("persistRotatedSession: scrive solo se il token atteso è ancora quello salvato", async () => {
  const { db, store } = fakeDb(session());
  assert.equal(await persistRotatedSession(db, "u1", ["altro"], { refreshToken: "x" }), false);
  assert.equal(store.get(SECRET_DOC)!.refreshToken, "old-refresh");
  assert.equal(await persistRotatedSession(db, "u1", ["old-refresh"], { refreshToken: "x" }), true);
  assert.equal(store.get(SECRET_DOC)!.refreshToken, "x");
  assert.equal("refreshToken" in store.get(PUBLIC_DOC)!, false);
});

test("personalIds: solo configurazione SINGLE, senza duplicati", () => {
  assert.deepEqual(
    personalIds([
      { id: "p1", configuration: "SINGLE" },
      { id: "p1", configuration: "SINGLE" },
      { id: "p2", configuration: "JOINT" },
      { id: "p3" },
      { id: " ", configuration: "SINGLE" },
    ]),
    ["p1"],
  );
});

/** Risposte GraphQL di un conto con due posizioni; `override` sostituisce singole operazioni. */
const brokerFetch = (override: Record<string, unknown> = {}, seen: Array<{ op: string; variables: Doc }> = []) => {
  const holding = (isin: string) => ({
    isin,
    name: isin,
    type: "ETF",
    inventory: { position: { filled: 2, fifoPrice: 10 } },
    quoteTick: {
      midPrice: 11,
      currency: "EUR",
      performancesByTimeframe: [{ timeframe: "ONE_DAY", performance: 0.01 }],
    },
  });
  const bp = (v: Doc) => ({ account: { brokerPortfolio: v } });
  const ok: Record<string, unknown> = {
    ResolveBrokerIds: { account: { id: "a1", brokerPortfolios: [{ id: "p1", configuration: "SINGLE" }] } },
    BrokerLimits: bp({ payments: { buyingPower: { cashBalance: 100 } } }),
    BrokerHoldings: bp({ inventory: { items: [holding("IE00B4L5Y983"), holding("US0378331005")] } }),
    BrokerTransactions: bp({ moreTransactions: { transactions: [] } }),
    BrokerSavingsPlans: bp({ inventory: { items: [] } }),
    BrokerPriceAlerts: bp({ priceAlerts: { itemsPerInstrument: [] } }),
    BrokerCryptoPriceAlerts: bp({}),
    DiscoverOvernightAccounts: { account: { savingsAccounts: [
      { __typename: "OvernightSavingsAccount", id: "s1", configuration: "SINGLE", state: "ACTIVE" },
      { __typename: "OvernightSavingsAccount", id: "s2", configuration: "JOINT", state: "ACTIVE" },
      { __typename: "FixedTermSavingsAccount", id: "s3", configuration: "SINGLE", state: "ACTIVE" },
    ] } },
    OvernightSummary: { account: { savingsAccount: { id: "s1", totalAmount: 50 } } },
    OvernightTransactions: { account: { savingsAccount: { moreTransactions: { transactions: [] } } } },
    ListFixedTermAccounts: { account: { fixedTermSavingsAccounts: [
      { id: "f1", configuration: "SINGLE", state: "ACTIVE", totalAmount: 1000 },
      { id: "f2", configuration: "JOINT", state: "ACTIVE", totalAmount: 9000 },
    ] } },
    GetFixedTermAccount: { account: { fixedTermSavingsAccount: null } },
    BrokerWatchlist: bp({ watchlist: { items: [] } }),
    BrokerPortfolioGroups: bp({ inventory: { portfolioGroups: { items: [] } } }),
    BrokerPortfolioChart: bp({ timeseries: [] }),
    ...override,
  };
  mockFetch((_url, init) => {
    const { operationName: op, variables } = JSON.parse(String(init.body)) as { operationName: string; variables: Doc };
    seen.push({ op, variables });
    const next = ok[op];
    const data = typeof next === "function" ? (next as (v: Doc) => unknown)(variables) : next;
    if (data === "FAIL") return json({ errors: [{ message: "secret-body" }] }, 500);
    assert.ok(data, `operazione inattesa: ${op}`);
    return json({ data });
  });
  return seen;
};

const runSync = () => {
  const { db } = fakeDb({});
  return fetchScalablePortfolioViaGraphQL(keyPair, accessToken(3600), undefined, "u1", db);
};

test("sync: conti cointestati esclusi e posizioni sintetiche per ogni titolo", async () => {
  const seen = brokerFetch();
  const res = await runSync();
  assert.deepEqual(res.failedSections, []);
  assert.deepEqual(res.transactions.map((t) => t.id), ["holding_IE00B4L5Y983", "holding_US0378331005"]);
  assert.equal(res.overnight?.balance, 50);
  assert.equal(res.fixedTermBalance, 1000);
  assert.deepEqual(seen.filter((c) => c.op === "OvernightSummary").map((c) => c.variables.savingsAccountId), ["s1"]);
});

test("sync: un errore sui movimenti non genera acquisti finti né un report fiscale", async () => {
  brokerFetch({ BrokerTransactions: "FAIL", BrokerLimits: "FAIL", BrokerWatchlist: "FAIL" });
  const res = await runSync();
  assert.deepEqual(res.transactions, []);
  assert.equal(res.taxReport, null);
  assert.deepEqual([...res.failedSections].sort(), ["cashEvents", "limits", "transactions", "watchlist"]);
});

test("sync: senza posizioni si interrompe e l'errore non contiene il corpo della risposta", async () => {
  brokerFetch({ BrokerHoldings: "FAIL" });
  await assert.rejects(runSync, (e: Error) => /HTTP 500/.test(e.message) && !e.message.includes("secret-body"));
});

test("sync: finiti i titoli, le pagine crypto successive non li richiedono di nuovo", async () => {
  const crypt = (v: Doc) => ({
    account: { brokerPortfolio: {
      ...(v.includeSecurities ? { moreTransactions: { transactions: [] } } : {}),
      crypto: { moreTransactions: {
        cursor: (v.cryptoInput as Doc).cursor ? null : "c2",
        transactions: [{ id: (v.cryptoInput as Doc).cursor ? "t2" : "t1", ticker: "BTC", coinQuantity: 1, amount: 5, side: "BUY" }],
      } },
    } },
  });
  const seen = brokerFetch({ BrokerTransactions: crypt });
  const res = await runSync();
  assert.deepEqual(res.failedSections, []);
  assert.deepEqual(res.transactions.map((t) => t.id), ["crypto_t1", "crypto_t2"]);
  assert.deepEqual(
    seen.filter((c) => c.op === "BrokerTransactions").map((c) => c.variables.includeSecurities),
    [true, false],
  );
});
