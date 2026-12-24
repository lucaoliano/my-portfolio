import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as crypto from "crypto";
import { FieldValue, type Firestore } from "firebase-admin/firestore";
import {
  fetchScalablePortfolioViaGraphQL,
  fetchScalableSecurityQuotes,
  persistRotatedSession,
  personalIds,
  refreshScalableToken,
} from "../src/scalableMcp.js";
import { parsePerformanceMatrix } from "../src/scalableInsights.js";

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
      isOutdated: isin === "US0378331005",
      performancesByTimeframe: [
        { timeframe: "ONE_DAY", performance: 0.01 },
        { timeframe: "YEAR_TO_DATE", performance: "0.125" },
      ],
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
    WealthPortfolios: { account: { wealthPortfolios: [] } },
    RetirementProducts: { productList: { single: [] } },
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

test("sync: rendimento da inizio anno e prezzo non aggiornato arrivano dalle posizioni", async () => {
  const seen = brokerFetch();
  const res = await runSync();
  assert.deepEqual(res.holdings.map((h) => [h.ytdChangePercent, h.isOutdated]), [[12.5, false], [12.5, true]]);
  assert.equal(seen.find((c) => c.op === "BrokerHoldings")!.variables.includeYearToDate, true);
});

test("sync: Wealth e previdenza personali, con apertura in corso e valori mancanti", async () => {
  const seen = brokerFetch({
    WealthPortfolios: { account: { wealthPortfolios: [
      { id: "w1", configuration: "SINGLE", personalizations: { name: "Casa" }, portfolioSummary: { name: "World" } },
      { id: "w2", configuration: "JOINT" },
      { id: "w3", configuration: "SINGLE", portfolioSummary: { cancelled: true } },
      { id: "w4", configuration: "SINGLE", portfolioSummary: { name: "Nuovo" } },
    ] } },
    WealthOverview: (v: Doc) => ({ portfolioOverview: { realTimeValuation: v.portfolioId === "w1" ? {
      dateTime: "2026-12-23T18:00:00", valuation: "1000.50", absoluteReturn: 50, simpleRateOfReturn: 0.04, timeWeightedReturn: "0.05",
    } : null } }),
    RetirementProducts: { productList: { single: [
      { id: "r1", configuration: "SINGLE", state: "INVESTED", accountOpeningStatus: "ACCOUNT_OPENED", productOffering: { displayName: "Pensione" } },
      { id: "r2", configuration: "SINGLE", state: "CREATED", accountOpeningStatus: "PENDING_ACCOUNT_OPENING", name: "In arrivo" },
      { id: "r3", configuration: "SINGLE", state: "FULLY_CANCELLED", accountOpeningStatus: "ACCOUNT_OPENED" },
    ] } },
    RetirementOverview: { product: { id: "r1", configuration: "SINGLE",
      performance: { summary: { currency: "EUR", valuation: 2000, timestampUtc: { time: "2026-12-23T18:00:00Z" }, returnsOverTime: [
        { timeframe: "ONE_YEAR", absoluteReturn: 1, relativeReturn: 0.01 },
        { timeframe: "MAX", absoluteReturn: 200, relativeReturn: 0.1 },
      ] } },
      withdrawalPlan: { phase: "ACCUMULATION", payoutStart: "2050-01", payoutEnd: "2070-01" },
    } },
  });
  const res = await runSync();
  assert.deepEqual(res.failedSections, []);
  assert.deepEqual(res.wealthPortfolios, [
    { id: "w1", name: "Casa", valuation: 1000.5, absoluteReturn: 50, returnPercent: 5, asOf: "2026-12-23T18:00:00" },
    { id: "w4", name: "Nuovo" },
  ]);
  assert.deepEqual(res.retirementAccounts, [
    { id: "r1", name: "Pensione", valuation: 2000, currency: "EUR", absoluteReturn: 200, returnPercent: 10,
      asOf: "2026-12-23T18:00:00Z", payoutStart: "2050-01", payoutEnd: "2070-01" },
    { id: "r2", name: "In arrivo", opening: true },
  ]);
  assert.deepEqual(seen.filter((c) => c.op === "RetirementOverview").map((c) => c.variables.productId), ["r1"]);
});

test("sync: un errore su Wealth o previdenza non blocca il resto", async () => {
  brokerFetch({ WealthPortfolios: "FAIL", RetirementProducts: "FAIL" });
  const res = await runSync();
  assert.deepEqual([...res.failedSections].sort(), ["retirement", "wealth"]);
  assert.equal(res.holdings.length, 2);
});

test("parsePerformanceMatrix: ordina dal più recente e ignora i valori mancanti", () => {
  const isin = "US0378331005";
  const data = (performanceMatrix: unknown) => ({ financialInstruments: { items: [{ isin, performanceMatrix }] } }) as never;
  assert.deepEqual(parsePerformanceMatrix(data({ performances: [
    { granularity: "YEARLY", performances: [
      { year: 2024, relativePerformance: "0.1" }, { year: 2025, relativePerformance: -0.05 }, { year: 2023, relativePerformance: null },
    ] },
    { granularity: "QUARTERLY", performances: [{ year: 2025, quarter: "Q1", relativePerformance: 0 }, { year: 2025, quarter: "Q4", relativePerformance: 0.02 }] },
    { granularity: "MONTHLY", performances: [{ year: 2025, month: "MARCH", relativePerformance: 0.01 }, { year: 2025, month: "BOH", relativePerformance: 1 }] },
  ] }), isin), {
    isin,
    monthly: [{ year: 2025, period: 3, percent: 1 }],
    quarterly: [{ year: 2025, period: 4, percent: 2 }, { year: 2025, period: 1, percent: 0 }],
    yearly: [{ year: 2025, percent: -5 }, { year: 2024, percent: 10 }],
  });
  assert.equal(parsePerformanceMatrix(data(null), isin), null);
  assert.throws(() => parsePerformanceMatrix({}, isin), /assenti/);
});

const quoteSession = () => ({ keyPair, accountId: "a1", portfolioId: "p1", accessToken: accessToken(3600) });
const tick = (midPrice: number) => ({
  midPrice, currency: "EUR", isOutdated: false, performancesByTimeframe: [{ timeframe: "ONE_DAY", performance: 0.02 }],
});
const HELD = "IE00B4L5Y983";
const OTHERS = ["DE0007164600", "FR0000120271", "NL0010273215"];

test("quotazioni: i titoli non in portafoglio arrivano in una sola richiesta, i mancanti uno per uno", async () => {
  const seen = brokerFetch({
    Quotes: { financialInstruments: { items: [
      { isin: OTHERS[0], name: "SAP", quoteTick: tick(200) },
      { isin: OTHERS[1], name: "Total", quoteTick: tick(60) },
      { isin: OTHERS[2], name: "ASML", quoteTick: null },
    ] } },
    BrokerQuote: { account: { brokerPortfolio: { security: { isin: OTHERS[2], name: "ASML", quoteTick: tick(700) } } } },
  });
  const res = await fetchScalableSecurityQuotes("u1", fakeDb({}).db, [HELD, ...OTHERS], quoteSession());
  assert.deepEqual(Object.values(res).map((q) => q.regularMarketPrice), [11, 200, 60, 700]);
  assert.equal(res[OTHERS[0]].regularMarketChangePercent, 2);
  assert.deepEqual(seen.map((c) => c.op), ["BrokerHoldings", "Quotes", "BrokerQuote"]);
  assert.deepEqual(seen[1].variables.isins, OTHERS);
});

// Ultimo test: il rifiuto sospende per qualche minuto le richieste in blocco del modulo.
test("quotazioni: se Scalable rifiuta il blocco si usa la richiesta singola e non si riprova subito", async () => {
  const seen = brokerFetch({
    Quotes: "FAIL",
    BrokerQuote: (v: Doc) => ({ account: { brokerPortfolio: { security: { isin: v.isin, name: "x", quoteTick: tick(5) } } } }),
  });
  const run = () => fetchScalableSecurityQuotes("u1", fakeDb({}).db, OTHERS, quoteSession());
  assert.equal(Object.keys(await run()).length, 3);
  assert.equal(Object.keys(await run()).length, 3);
  assert.equal(seen.filter((c) => c.op === "Quotes").length, 1);
  assert.equal(seen.filter((c) => c.op === "BrokerQuote").length, 6);
});
