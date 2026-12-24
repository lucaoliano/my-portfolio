import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as crypto from "crypto";
import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { syncScalableForUser } from "../src/scalableMcp.js";

const BASE = "portfolios/u1";
const PUBLIC_DOC = `${BASE}/settings/integration_scalable`;
const SECRET_DOC = `${BASE}/private/integration_scalable`;
const APPLE = "US0378331005";

type Doc = Record<string, unknown>;

function fakeDb(initial: Record<string, Doc>) {
  const store = new Map<string, Doc>(Object.entries(initial));
  /** Percorsi scritti o cancellati, per controllare che cosa tocca ogni sincronizzazione */
  const writes: string[] = [];
  const write = (path: string, data: Doc, merge: boolean) => {
    writes.push(path);
    const next: Doc = merge ? { ...(store.get(path) || {}) } : {};
    for (const [k, v] of Object.entries(data)) {
      assert.notEqual(v, undefined, `Firestore rifiuta undefined: ${path}.${k}`);
      if (v instanceof FieldValue) delete next[k];
      else next[k] = v;
    }
    store.set(path, next);
  };
  const remove = (path: string) => {
    writes.push(path);
    store.delete(path);
  };
  const ref = (path: string) => ({
    path,
    get: async () => ({ exists: store.has(path), data: () => store.get(path) }),
    set: async (data: Doc, opts?: { merge?: boolean }) => write(path, data, Boolean(opts?.merge)),
    update: async (data: Doc) => {
      if (!store.has(path)) throw new Error("NOT_FOUND");
      write(path, data, true);
    },
    delete: async () => remove(path),
  });
  type Ref = ReturnType<typeof ref>;
  const list = (prefix: string, filter: (d: Doc) => boolean = () => true) => {
    const docs = Array.from(store.entries())
      .filter(([path, data]) => path.startsWith(`${prefix}/`) && !path.slice(prefix.length + 1).includes("/") && filter(data))
      .map(([path, data]) => ({ id: path.slice(prefix.length + 1), data: () => data }));
    return { docs, forEach: (fn: (d: typeof docs[number]) => void) => docs.forEach(fn) };
  };
  const db = {
    doc: ref,
    collection: (path: string) => ({
      doc: (id: string) => ref(`${path}/${id}`),
      get: async () => list(path),
      where: (field: string, _op: string, value: unknown) => ({ get: async () => list(path, (d) => d[field] === value) }),
    }),
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        set: (r: Ref, data: Doc, opts?: { merge?: boolean }) => ops.push(() => write(r.path, data, Boolean(opts?.merge))),
        update: (r: Ref, data: Doc) => ops.push(() => write(r.path, data, true)),
        delete: (r: Ref) => ops.push(() => remove(r.path)),
        commit: async () => ops.forEach((op) => op()),
      };
    },
    runTransaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        get: (r: Ref) => r.get(),
        set: (r: Ref, data: Doc, opts?: { merge?: boolean }) => write(r.path, data, Boolean(opts?.merge)),
        update: (r: Ref, data: Doc) => write(r.path, data, true),
      }),
  } as unknown as Firestore;
  return { db, store, writes };
}

const ec = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
// Non va verificato: scade tra un'ora, quindi nessun rinnovo
const token = () => `${enc({ alg: "RS256" })}.${enc({ exp: Math.floor(Date.now() / 1000) + 3600, person_id: "person-1" })}.x`;

const session = (extra: Record<string, Doc> = {}) => ({
  [PUBLIC_DOC]: { enabled: true, status: "connected" },
  [SECRET_DOC]: {
    apiToken: token(),
    dpopPrivateKey: ec.privateKey.export({ format: "pem", type: "pkcs8" }) as string,
    dpopPublicKeyJwk: ec.publicKey.export({ format: "jwk" }),
  },
  ...extra,
});

interface Broker {
  portfolios: string[];
  filled: number;
  txs: Doc[] | "FAIL";
  cash: number;
  onOperation?: (op: string) => void;
}
const tx = (id: string, quantity: number): Doc => ({
  __typename: "BrokerSecurityTransactionSummary", id, isin: APPLE, quantity, amount: quantity * 100,
  side: "BUY", securityTransactionType: "SINGLE", currency: "EUR", lastEventDateTime: "2026-03-10T10:00:00Z",
});

const realFetch = globalThis.fetch;
const realEmulator = process.env.FUNCTIONS_EMULATOR;

/** Conto con una sola posizione (Apple); il test cambia `broker` tra una sincronizzazione e l'altra. */
function mockBroker(over: Partial<Broker> = {}) {
  const broker: Broker = { portfolios: ["p1"], filled: 2, txs: [tx("t1", 2)], cash: 100, ...over };
  const seen: string[] = [];
  const bp = (v: Doc) => ({ account: { brokerPortfolio: v } });
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    const { operationName: op } = JSON.parse(String(init.body)) as { operationName: string };
    seen.push(op);
    broker.onOperation?.(op);
    const answers: Record<string, () => unknown> = {
      ResolveBrokerIds: () => ({ account: { id: "a1", brokerPortfolios: broker.portfolios.map((id) => ({ id, configuration: "SINGLE" })) } }),
      BrokerLimits: () => bp({ payments: { buyingPower: { cashBalance: broker.cash } } }),
      BrokerHoldings: () => bp({ inventory: { items: broker.filled > 0 ? [{
        isin: APPLE, name: "Apple", type: "STOCK", inventory: { position: { filled: broker.filled, fifoPrice: 100 } },
        quoteTick: { midPrice: 110, currency: "EUR", performancesByTimeframe: [{ timeframe: "ONE_DAY", performance: 0.01 }] },
      }] : [] } }),
      BrokerTransactions: () => broker.txs === "FAIL" ? null : bp({ moreTransactions: { transactions: broker.txs } }),
      BrokerTransactionDetails: () => bp({ transactionDetails: { fee: 1, averagePrice: 100 } }),
      BrokerSavingsPlans: () => bp({ inventory: { items: [] } }),
      BrokerPriceAlerts: () => bp({ priceAlerts: { itemsPerInstrument: [] } }),
      BrokerCryptoPriceAlerts: () => bp({}),
      DiscoverOvernightAccounts: () => ({ account: { savingsAccounts: [] } }),
      ListFixedTermAccounts: () => ({ account: { fixedTermSavingsAccounts: [] } }),
      BrokerWatchlist: () => bp({ watchlist: { items: [] } }),
      BrokerPortfolioGroups: () => bp({ inventory: { portfolioGroups: { items: [] } } }),
      BrokerPortfolioChart: () => bp({ timeseries: [] }),
      WealthPortfolios: () => ({ account: { wealthPortfolios: [] } }),
      RetirementProducts: () => ({ productList: { single: [] } }),
    };
    assert.ok(answers[op], `operazione inattesa: ${op}`);
    const data = answers[op]();
    return new Response(JSON.stringify(data ? { data } : {}), { status: data ? 200 : 500 });
  }) as typeof fetch;
  return { broker, seen };
}

beforeEach(() => {
  process.env.FUNCTIONS_EMULATOR = "true";
});
afterEach(() => {
  globalThis.fetch = realFetch;
  if (realEmulator === undefined) delete process.env.FUNCTIONS_EMULATOR;
  else process.env.FUNCTIONS_EMULATOR = realEmulator;
});

function setup(initial: Record<string, Doc> = {}, over: Partial<Broker> = {}) {
  const fake = fakeDb(session(initial));
  const mock = mockBroker(over);
  const sync = async (mode?: string) => {
    fake.store.delete(`${BASE}/private/rate_limit_syncScalablePortfolio`);
    fake.writes.length = 0;
    mock.seen.length = 0;
    return syncScalableForUser(fake.db, "u1", mode ? { mode: mode as "auto" } : {});
  };
  const config = () => fake.store.get(PUBLIC_DOC)!;
  const txDocs = () => Array.from(fake.store.keys()).filter((k) => k.startsWith(`${BASE}/transactions/`)).map((k) => k.split("/").pop()!).sort();
  const userWrites = () => fake.writes.filter((w) => w.includes("/transactions/") || w.includes("/assets/"));
  return { ...fake, ...mock, sync, config, txDocs, userWrites };
}

test("completa: marca il deposito, e la seconda identica non scrive movimenti né schede", async () => {
  const env = setup({
    [PUBLIC_DOC]: { enabled: true, status: "connected", sessionStartedAt: "2026-03-01T10:00:00.000Z" },
    [`${BASE}/transactions/m1`]: { symbol: "AAPL", name: "Apple", quantity: 2, purchasePrice: 100, date: "2026-03-10", type: "BUY" },
  });
  const first = await env.sync();
  assert.equal(first.mode, "full");
  assert.deepEqual(env.txDocs(), ["m1"]);
  assert.equal(env.store.get(`${BASE}/transactions/m1`)!.scalablePortfolioId, "p1");
  assert.equal(env.config().syncedPortfolioId, "p1");
  assert.deepEqual(env.config().positionMismatches, []);
  assert.ok(env.config().lastFullSyncAt);

  const second = await env.sync();
  assert.deepEqual(env.userWrites(), []);
  assert.equal(second.mode === "full" && second.updatedCount + second.importedCount, 0);
  assert.equal(env.config().sessionStartedAt, "2026-03-01T10:00:00.000Z");
});

test("completa: con il cambio di deposito i vecchi movimenti restano", async () => {
  const env = setup();
  await env.sync();
  const before = env.store.get(`${BASE}/transactions/scalable_t1`);
  env.broker.portfolios = ["p2"];
  env.broker.txs = [tx("t2", 2)];
  await env.sync("auto");
  assert.deepEqual(env.txDocs(), ["scalable_t1", "scalable_t2"]);
  assert.deepEqual(env.store.get(`${BASE}/transactions/scalable_t1`), before);
  assert.equal(env.store.get(`${BASE}/transactions/scalable_t2`)!.scalablePortfolioId, "p2");
  assert.equal(env.config().syncedPortfolioId, "p2");
  assert.deepEqual(env.config().positionMismatches, []);
});

test("completa: l'acquisto sintetico sparisce quando arrivano i movimenti veri", async () => {
  const env = setup({}, { txs: [] });
  await env.sync();
  assert.deepEqual(env.txDocs(), [`scalable_holding_${APPLE}`]);
  env.broker.txs = "FAIL";
  await env.sync();
  assert.deepEqual(env.txDocs(), [`scalable_holding_${APPLE}`]);
  env.broker.txs = [tx("t1", 2)];
  await env.sync();
  assert.deepEqual(env.txDocs(), ["scalable_t1"]);
  assert.deepEqual(env.config().positionMismatches, []);
});

test("completa: differenze salvate, e lasciate invariate se i movimenti non arrivano", async () => {
  const env = setup({}, { filled: 3 });
  await env.sync();
  const expected = [{ isin: APPLE, name: "Apple", appQuantity: 2, scalableQuantity: 3 }];
  assert.deepEqual(env.config().positionMismatches, expected);
  const lastFull = env.config().lastFullSyncAt;
  const reference = env.config().syncedHoldings;

  env.broker.txs = "FAIL";
  env.broker.filled = 9;
  await new Promise((resolve) => setTimeout(resolve, 5));
  await env.sync();
  assert.deepEqual(env.config().positionMismatches, expected);
  assert.equal(env.config().lastFullSyncAt, lastFull);
  assert.deepEqual(env.config().syncedHoldings, reference);
  assert.deepEqual(env.config().lastFullSyncIncompleteSections, ["transactions", "cashEvents"]);
});

test("rapida: aggiorna solo liquidità e quotazioni", async () => {
  const env = setup({
    [`${BASE}/transactions/m1`]: { symbol: "AAPL", name: "Apple", quantity: 2, purchasePrice: 100, date: "2026-03-10", type: "BUY" },
  });
  await env.sync();
  Object.assign(env.store.get(PUBLIC_DOC)!, { fixedTermBalance: 7, wealthPortfolios: [{ id: "w" }] });
  env.broker.cash = 250;
  const res = await env.sync("auto");
  assert.equal(res.mode, "quick");
  assert.equal(res.cashBalance, 250);
  assert.equal(env.config().cashBalance, 250);
  assert.equal(env.config().fixedTermBalance, 7);
  assert.deepEqual(env.config().wealthPortfolios, [{ id: "w" }]);
  assert.ok(!env.seen.includes("BrokerTransactions"));
  assert.deepEqual(env.writes.filter((w) => !w.includes("/private/")).sort(), [PUBLIC_DOC, `${BASE}/settings/scalable_quotes`].sort());
});

test("rapida: passa alla completa quando serve", async () => {
  const env = setup();
  await env.sync();
  const expectMode = async (mode: string, requested = "auto") => assert.equal((await env.sync(requested)).mode, mode);
  await expectMode("quick");
  await expectMode("full", "boh");
  assert.equal((await env.sync()).mode, "full");

  env.broker.filled = 3;
  env.broker.txs = [tx("t1", 2), tx("t2", 1)];
  await expectMode("full");
  assert.deepEqual(env.txDocs(), ["scalable_t1", "scalable_t2"]);
  await expectMode("quick");

  for (const patch of [
    { lastFullSyncAt: new Date(Date.now() - 7 * 3600_000).toISOString() },
    { lastFullSyncAt: new Date(Date.now() - 40 * 60_000).toISOString(), positionMismatches: [{ isin: APPLE }] },
    { lastFullSyncAt: new Date(Date.now() - 40 * 60_000).toISOString(), lastFullSyncIncompleteSections: ["watchlist"] },
    { selectedPortfolioId: "p9" },
  ]) {
    Object.assign(env.store.get(PUBLIC_DOC)!, patch);
    await expectMode("full");
  }
});

for (const mode of ["full", "auto"]) {
  test(`scollegamento a metà sincronizzazione (${mode}): non si scrive nulla`, async () => {
    const env = setup();
    await env.sync();
    env.broker.cash = 999;
    env.broker.onOperation = (op) => {
      if (op !== "BrokerHoldings") return;
      env.store.delete(SECRET_DOC);
      env.store.set(PUBLIC_DOC, { enabled: false, status: "disconnected" });
    };
    await assert.rejects(() => env.sync(mode === "auto" ? "auto" : undefined), (e: { code?: string }) => e.code === "aborted");
    assert.deepEqual(env.config(), { enabled: false, status: "disconnected" });
    assert.deepEqual(env.writes.filter((w) => !w.includes("/private/")), []);
  });
}
