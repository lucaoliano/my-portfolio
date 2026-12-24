import { HttpsError } from "firebase-functions/v2/https";

export const DEFAULT_SCALABLE_MCP_URL = "https://mcp.scalable.capital/mcp";

export const ALLOWED_MCP_HOSTS = new Set(["mcp.scalable.capital"]);

// Ordini annullati/rifiutati non devono diventare acquisti nel portafoglio
export const NON_EXECUTED_TX_STATUS = /CANCEL|REJECT|EXPIRE|FAIL/i;

export const SCALABLE_GRAPHQL_ENDPOINT = "https://de.scalable.capital/api/cli/graphql";

export const SCALABLE_CLIENT_ID = "yBM3BrpRgwSTJZRdJllvtD6jJEmyxWfE";

export const SCALABLE_ISSUER = "https://secure.scalable.capital";

export const SCALABLE_AUDIENCE = "https://de.scalable.capital/api-gateway";

export const SCALABLE_TOKEN_ENDPOINT = `${SCALABLE_ISSUER}/oauth/token`;

// Revoca del token (RFC 7009).
export const SCALABLE_REVOKE_ENDPOINT = `${SCALABLE_ISSUER}/oauth/revoke`;

/** Versione di scalable-cli a cui sono allineati query, OAuth e regole di selezione dei conti. */
export const SCALABLE_USER_AGENT = "scalable-cli/1.5.1";

export const MAX_TX_PAGES = 30;

export const MAX_TX_DETAILS_PER_SYNC = 25;

export const isEmulatorEnv = (): boolean => process.env.FUNCTIONS_EMULATOR === "true";

export const isDemoToken = (token: string): boolean =>
  token.toLowerCase().startsWith("demo") || token.toLowerCase().startsWith("mock");

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const isLegacyMcpEnabled = (): boolean => isEmulatorEnv() || process.env.ENABLE_LEGACY_MCP === "true";

export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 20000,
): Promise<Response> {
  // Mai seguire redirect: un 307/308 inoltrerebbe token e corpo della richiesta a un altro indirizzo
  const res = await fetch(url, {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
    throw new Error(`Scalable HTTP ${res.status}: redirect rifiutato per sicurezza.`);
  }
  return res;
}

export function sanitizeErrorForClient(err: unknown, fallback: string): string {
  if (err instanceof HttpsError) return err.message;
  const raw = err instanceof Error ? err.message : String(err || "");
  if (/rinnovo sessione|scadut|revocat|obbligatori|non configurat|mancante|non attiva|non autorizzat/i.test(raw)) {
    return raw.slice(0, 180);
  }
  return fallback;
}

export const SCALABLE_ISIN_PATTERN = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
