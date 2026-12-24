import * as crypto from "crypto";
import { SCALABLE_USER_AGENT, fetchWithTimeout } from "./config.js";
import { ScalableKeyPair } from "./types.js";

/**
 * Generates an RFC 9449 compliant DPoP proof for Scalable Capital requests.
 */
export function createDpopProof(
  method: string,
  url: string,
  keyPair: ScalableKeyPair,
  nonce?: string,
  accessToken?: string,
): string {
  const header = {
    typ: "dpop+jwt",
    alg: "ES256",
    jwk: keyPair.publicJwk,
  };
  const payload: Record<string, unknown> = {
    htm: method.toUpperCase(),
    htu: url.split("?")[0].split("#")[0],
    iat: Math.floor(Date.now() / 1000),
    jti: crypto.randomBytes(16).toString("hex"),
  };
  if (nonce) {
    payload.nonce = nonce;
  }
  if (accessToken) {
    payload.ath = crypto.createHash("sha256").update(accessToken).digest("base64url");
  }

  const b64Header = Buffer.from(JSON.stringify(header)).toString("base64url");
  const b64Payload = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signingInput = `${b64Header}.${b64Payload}`;

  const signer = crypto.createSign("SHA256");
  signer.update(signingInput);
  const signature = signer.sign(
    {
      key: keyPair.privateKey,
      dsaEncoding: "ieee-p1363",
    },
    "base64url",
  );

  return `${signingInput}.${signature}`;
}

interface ScalableOAuthResult {
  ok: boolean;
  status: number;
  data: Record<string, unknown> & { error?: string; error_description?: string };
}

/**
 * POST verso gli endpoint OAuth di Scalable con prova DPoP. Come in scalable-cli ripete la richiesta
 * una sola volta e solo se il server chiede davvero un nonce: un 400 qualsiasi che riporta anche
 * l'header DPoP-Nonce (es. authorization_pending, invalid_grant) non va rigiocato.
 */
export async function postScalableOAuthForm(
  url: string,
  form: Record<string, string>,
  keyPair?: ScalableKeyPair,
  timeoutMs = 15_000,
): Promise<ScalableOAuthResult> {
  const body = new URLSearchParams(form).toString();
  let nonce: string | undefined;
  for (let attempt = 0; ; attempt++) {
    const headers: Record<string, string> = {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": SCALABLE_USER_AGENT,
    };
    if (keyPair) headers.DPoP = createDpopProof("POST", url, keyPair, nonce);
    const res = await fetchWithTimeout(url, { method: "POST", headers, body }, timeoutMs);
    const rawText = await res.text().catch(() => "");
    const retryNonce = res.headers.get("dpop-nonce")?.trim();
    const nonceRequested = res.status === 401 || /use_dpop_nonce|invalid_dpop_proof/i.test(rawText);
    if (attempt === 0 && !res.ok && keyPair && retryNonce && nonceRequested) {
      nonce = retryNonce;
      continue;
    }
    let data: ScalableOAuthResult["data"] = {};
    try {
      const parsed: unknown = JSON.parse(rawText);
      if (parsed && typeof parsed === "object") data = parsed as ScalableOAuthResult["data"];
    } catch {
      // corpo vuoto o non JSON (es. risposta di revoca)
    }
    return { ok: res.ok, status: res.status, data };
  }
}
