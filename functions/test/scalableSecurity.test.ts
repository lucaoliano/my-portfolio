import test from "node:test";
import assert from "node:assert/strict";
import * as crypto from "crypto";
import type { Firestore } from "firebase-admin/firestore";
import type { CallableRequest } from "firebase-functions/v2/https";
import { assertAuthorizedRequest, enforceRateLimit } from "../src/authGuard.js";
import {
  decryptSecretFields,
  decryptSecretString,
  encryptSecretFields,
  encryptSecretString,
  resetSecretsKeyCacheForTest,
  splitScalableConfig,
} from "../src/scalableVault.js";
import {
  createDpopProof,
  deriveAssetClass,
  validateScalableJwtClaims,
  verifyJwtSignatureWithJwks,
} from "../src/scalableMcp.js";

const SCALABLE_ISSUER = "https://secure.scalable.capital";
const SCALABLE_AUDIENCE = "https://de.scalable.capital/api-gateway";
const SCALABLE_CLIENT_ID = "yBM3BrpRgwSTJZRdJllvtD6jJEmyxWfE";

const withEnv = async (vars: Record<string, string | undefined>, fn: () => void | Promise<void>) => {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetSecretsKeyCacheForTest();
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetSecretsKeyCacheForTest();
  }
};

function signRsaJwt(
  privateKey: crypto.KeyObject,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): string {
  const h = Buffer.from(JSON.stringify(header)).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const input = `${h}.${p}`;
  const sig = crypto.sign("RSA-SHA256", Buffer.from(input, "utf8"), privateKey).toString("base64url");
  return `${input}.${sig}`;
}

test("scalableVault: AES-256-GCM round-trip, tamper detection, and fail-closed prod mode", async () => {
  const hexKey = crypto.randomBytes(32).toString("hex");
  await withEnv(
    { SCALABLE_SECRETS_KEY: hexKey, FUNCTIONS_EMULATOR: undefined, ALLOW_PLAINTEXT_SECRETS: undefined },
    () => {
      const secret = "super-secret-refresh-token";
      const enc = encryptSecretString(secret);
      assert.ok(enc.startsWith("enc:v1:"));
      assert.notEqual(enc, secret);
      assert.equal(decryptSecretString(enc), secret);

      // Tampering ciphertext/auth tag must throw
      const parts = enc.split(":");
      parts[4] = parts[4].slice(0, -2) + (parts[4].endsWith("AA") ? "BB" : "AA");
      assert.throws(() => decryptSecretString(parts.join(":")));

      // Encrypt/decrypt fields object
      const obj = encryptSecretFields(
        { apiToken: "tok-1", refreshToken: "ref-1", publicFlag: true },
        ["apiToken", "refreshToken"],
      );
      assert.ok(String(obj.apiToken).startsWith("enc:v1:"));
      assert.equal(obj.publicFlag, true);
      const decObj = decryptSecretFields(obj, ["apiToken", "refreshToken"]);
      assert.equal(decObj.apiToken, "tok-1");
      assert.equal(decObj.refreshToken, "ref-1");
    },
  );

  // Missing key in non-emulator environment must fail closed
  await withEnv(
    { SCALABLE_SECRETS_KEY: undefined, FUNCTIONS_EMULATOR: undefined, ALLOW_PLAINTEXT_SECRETS: undefined },
    () => {
      assert.throws(() => encryptSecretString("plaintext-secret"), /SCALABLE_SECRETS_KEY mancante/);
    },
  );

  // Missing key inside Firebase emulator is allowed for local development
  await withEnv({ SCALABLE_SECRETS_KEY: undefined, FUNCTIONS_EMULATOR: "true" }, () => {
    assert.equal(encryptSecretString("dev-token"), "dev-token");
  });

  // Malformed key throws
  await withEnv({ SCALABLE_SECRETS_KEY: "too-short" }, () => {
    assert.throws(() => encryptSecretString("x"), /32 byte/);
  });
});

test("scalableVault: splitScalableConfig keeps secrets out of public document", () => {
  const { publicData, secretData } = splitScalableConfig({
    enabled: true,
    status: "connected",
    apiToken: "acc-123",
    refreshToken: "ref-123",
    idToken: "id-123",
    sessionId: "sess-123",
    dpopPrivateKey: "priv-pem",
    dpopPublicKeyJwk: { kty: "EC" },
    autoSync: true,
    undefinedField: undefined,
  });

  assert.equal(publicData.apiToken, undefined);
  assert.equal(publicData.refreshToken, undefined);
  assert.equal(publicData.dpopPrivateKey, undefined);
  assert.equal(publicData.hasApiToken, true);
  assert.equal(publicData.hasRefreshToken, true);
  assert.equal(publicData.autoSync, true);
  assert.equal("undefinedField" in publicData, false);
  assert.equal(secretData.apiToken, "acc-123");
  assert.equal(secretData.dpopPrivateKey, "priv-pem");
});

test("authGuard: enforces authentication, App Check, and verified allowlists", async () => {
  const baseReq = (overrides: Record<string, unknown>): CallableRequest<unknown> =>
    overrides as unknown as CallableRequest<unknown>;

  assert.throws(() => assertAuthorizedRequest(baseReq({})), /autenticato/);

  await withEnv({ FUNCTIONS_EMULATOR: undefined, ENFORCE_APP_CHECK: "true", ALLOWED_USER_EMAILS: undefined, ALLOWED_USER_UIDS: undefined }, () => {
    assert.throws(
      () => assertAuthorizedRequest(baseReq({ auth: { uid: "u1", token: {} } })),
      /App Check/,
    );
    assert.equal(
      assertAuthorizedRequest(baseReq({ auth: { uid: "u1", token: {} }, app: { appId: "a1" } })),
      "u1",
    );
  });

  await withEnv(
    { FUNCTIONS_EMULATOR: "true", ENFORCE_APP_CHECK: "true", ALLOWED_USER_EMAILS: "Luca@Example.com", ALLOWED_USER_UIDS: "uid-99" },
    () => {
      // Unverified email must be denied
      assert.throws(
        () =>
          assertAuthorizedRequest(
            baseReq({ auth: { uid: "u2", token: { email: "luca@example.com", email_verified: false } } }),
          ),
        /non autorizzato/,
      );
      // Verified email allowed (case-insensitive)
      assert.equal(
        assertAuthorizedRequest(
          baseReq({ auth: { uid: "u2", token: { email: "luca@example.com", email_verified: true } } }),
        ),
        "u2",
      );
      // Explicit UID allowed
      assert.equal(
        assertAuthorizedRequest(baseReq({ auth: { uid: "uid-99", token: {} } })),
        "uid-99",
      );
    },
  );
});

test("scalableMcp: strict JWT claims and RSA JWKS verification", () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" }) as { kty: string; n: string; e: string };
  const nowSec = Math.floor(Date.now() / 1000);

  const validToken = signRsaJwt(
    privateKey,
    { alg: "RS256", typ: "JWT", kid: "key-1" },
    {
      "iss": `${SCALABLE_ISSUER}/`,
      "aud": [SCALABLE_AUDIENCE, "https://other.example"],
      "azp": SCALABLE_CLIENT_ID,
      "exp": nowSec + 3600,
      "iat": nowSec,
      "nbf": nowSec - 10,
      "https://de.scalable.capital/person_id": "person-abc",
    },
  );

  const { kid } = validateScalableJwtClaims(validToken, "person-abc");
  assert.equal(kid, "key-1");
  verifyJwtSignatureWithJwks(validToken, kid, [
    { kid: "key-1", kty: "RSA", use: "sig", alg: "RS256", n: jwk.n, e: jwk.e },
  ]);

  // Wrong expected person_id
  assert.throws(() => validateScalableJwtClaims(validToken, "person-other"), /account diverso/);

  // Missing kid, missing exp, wrong alg, wrong azp must fail
  assert.throws(
    () =>
      validateScalableJwtClaims(
        signRsaJwt(privateKey, { alg: "RS256" }, { iss: SCALABLE_ISSUER, aud: SCALABLE_AUDIENCE, exp: nowSec + 60 }),
      ),
    /kid/,
  );
  assert.throws(
    () =>
      validateScalableJwtClaims(
        signRsaJwt(privateKey, { alg: "RS256", kid: "k1" }, { iss: SCALABLE_ISSUER, aud: SCALABLE_AUDIENCE }),
      ),
    /exp/,
  );
  assert.throws(
    () =>
      validateScalableJwtClaims(
        signRsaJwt(
          privateKey,
          { alg: "RS256", kid: "k1" },
          { iss: SCALABLE_ISSUER, aud: [SCALABLE_AUDIENCE, "extra"], azp: "wrong-client", exp: nowSec + 60 },
        ),
      ),
    /azp/,
  );

  // Signature mismatch or JWK wrong use
  const { publicKey: otherPub } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const otherJwk = otherPub.export({ format: "jwk" }) as { n: string; e: string };
  assert.throws(
    () =>
      verifyJwtSignatureWithJwks(validToken, "key-1", [
        { kid: "key-1", kty: "RSA", use: "sig", alg: "RS256", n: otherJwk.n, e: otherJwk.e },
      ]),
    /firma crittografica/,
  );
  assert.throws(
    () =>
      verifyJwtSignatureWithJwks(validToken, "key-1", [
        { kid: "key-1", kty: "RSA", use: "enc", alg: "RS256", n: jwk.n, e: jwk.e },
      ]),
    /use non valido/,
  );
});

test("scalableMcp: DPoP proof structure and deriveAssetClass", () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const keyPair = {
    privateKey: privateKey.export({ format: "pem", type: "pkcs8" }) as string,
    publicJwk: { kty: jwk.kty!, crv: jwk.crv!, x: jwk.x!, y: jwk.y! },
  };
  const proof = createDpopProof(
    "post",
    "https://de.scalable.capital/api/cli/graphql?foo=bar#frag",
    keyPair,
    "nonce-123",
    "access-tok-xyz",
  );
  const parts = proof.split(".");
  assert.equal(parts.length, 3);
  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as Record<string, unknown>;
  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
  assert.equal(header.typ, "dpop+jwt");
  assert.equal(header.alg, "ES256");
  assert.equal(payload.htm, "POST");
  assert.equal(payload.htu, "https://de.scalable.capital/api/cli/graphql");
  assert.equal(payload.nonce, "nonce-123");
  assert.equal(
    payload.ath,
    crypto.createHash("sha256").update("access-tok-xyz").digest("base64url"),
  );

  assert.equal(deriveAssetClass("CRYPTO", "Bitcoin"), "Criptovalute");
  assert.equal(deriveAssetClass("ETF", "Xtrackers EUR Overnight Rate Swap"), "Liquidità");
  assert.equal(deriveAssetClass("ETC", "Invesco Physical Gold"), "Materie prime");
  assert.equal(deriveAssetClass("ETF", "iShares Global Aggregate Bond"), "Obbligazioni");
  assert.equal(deriveAssetClass("ETF", "iShares Core MSCI World"), "Azioni");
  assert.equal(deriveAssetClass("UNKNOWN", "Mystery Instrument"), null);
});

test("authGuard: enforceRateLimit isolates per-action docs and blocks rapid bursts", async () => {
  const store = new Map<string, Record<string, unknown>>();
  const mockDb = {
    doc: (path: string) => ({ path }),
    runTransaction: async (fn: (tx: {
      get: (ref: { path: string }) => Promise<{ data: () => Record<string, unknown> | undefined }>;
      set: (ref: { path: string }, val: Record<string, unknown>) => void;
    }) => Promise<void>) => {
      await fn({
        get: async (ref) => ({ data: () => store.get(ref.path) }),
        set: (ref, val) => {
          store.set(ref.path, val);
        },
      });
    },
  } as unknown as Firestore;

  await enforceRateLimit(mockDb, "u1", "getQuotes", { windowMs: 60_000, maxInWindow: 2 });
  await enforceRateLimit(mockDb, "u1", "getDailyChanges", { windowMs: 60_000, maxInWindow: 2 });
  assert.ok(store.has("portfolios/u1/private/rate_limit_getQuotes"));
  assert.ok(store.has("portfolios/u1/private/rate_limit_getDailyChanges"));

  await enforceRateLimit(mockDb, "u1", "getQuotes", { windowMs: 60_000, maxInWindow: 2 });
  await assert.rejects(
    () => enforceRateLimit(mockDb, "u1", "getQuotes", { windowMs: 60_000, maxInWindow: 2 }),
    /limite temporaneo/,
  );

  // Cooldown check
  await enforceRateLimit(mockDb, "u1", "startAuth", { minIntervalMs: 5000 });
  await assert.rejects(
    () => enforceRateLimit(mockDb, "u1", "startAuth", { minIntervalMs: 5000 }),
    /Tropp[e|i] richieste|ravvicinate/i,
  );
});
