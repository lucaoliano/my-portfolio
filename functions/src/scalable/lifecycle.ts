import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { onCall, HttpsError, CallableRequest } from "firebase-functions/v2/https";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { assertAuthorizedRequest, enforceRateLimit } from "../authGuard.js";
import {
  readScalableConfig,
  scalablePendingAuthRef,
  scalablePublicConfigRef,
  scalableSecretsRef,
  writeScalableConfig,
} from "../scalableVault.js";
import {
  DEFAULT_SCALABLE_MCP_URL,
  isEmulatorEnv,
  isDemoToken,
  isLegacyMcpEnabled,
  sanitizeErrorForClient,
} from "./config.js";
import { TestConnectionData, ScalableKeyPair, ScalableRefreshError } from "./types.js";
import { markScalableExpiredIfTokenUnchanged } from "./session.js";
import { refreshScalableToken, revokeScalableCredentials } from "./client.js";
import { resolveScalableIds } from "./account.js";
import { createMcpClient } from "./legacyMcp.js";

/**
 * Callable Function to test connection to Scalable Capital MCP server or direct DPoP GraphQL.
 */
export const testScalableMcp = onCall(async (request: CallableRequest<TestConnectionData>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato per testare la connessione.");
  const db = getFirestore();
  await enforceRateLimit(db, userId, "testScalableMcp", { windowMs: 60_000, maxInWindow: 10 });

  const { serverUrl, apiToken } = request.data || {};
  const cleanToken = (apiToken || "").trim();

  if (isDemoToken(cleanToken)) {
    if (!isEmulatorEnv()) {
      throw new HttpsError("invalid-argument", "La modalità demo è disponibile solo in sviluppo.");
    }
    await writeScalableConfig(db, userId, {
      enabled: true,
      apiToken: cleanToken,
      serverUrl: DEFAULT_SCALABLE_MCP_URL,
      status: "connected",
      lastTestedAt: new Date().toISOString(),
      sessionStartedAt: FieldValue.delete(),
      errorMessage: FieldValue.delete(),
    });
    return {
      success: true,
      mode: "sandbox",
      message: "Connessione stabilita con successo in modalità Sandbox/Demo!",
      tools: [
        "broker_overview",
        "get_holdings",
        "get_transactions",
        "get_cash_balance",
        "get_savings_plans",
        "get_price_alerts",
      ],
      serverInfo: {
        name: "Scalable Capital Agentic Investing (Demo/Sandbox)",
        version: "1.0.0",
      },
    };
  }

  const configSnap = await readScalableConfig(db, userId);
  const config = configSnap.data();

  if (config?.dpopPrivateKey && config?.dpopPublicKeyJwk) {
    const keyPair: ScalableKeyPair = {
      privateKey: config.dpopPrivateKey as string,
      publicJwk: config.dpopPublicKeyJwk as { kty: string; crv: string; x: string; y: string },
    };
    const currentToken = cleanToken || (config.apiToken as string);
    try {
      const { accountId, portfolioId } = await resolveScalableIds(
        keyPair,
        currentToken,
        config.refreshToken as string | undefined,
        userId,
        db,
        config.idToken as string | undefined,
        config.sessionId as string | undefined,
        config.selectedPortfolioId as string | undefined,
      );

      return {
        success: true,
        mode: "live",
        message: `Connessione stabilita con successo a Scalable Capital! Account: ${accountId}, Portafoglio: ${portfolioId}`,
        tools: [
          "broker_overview",
          "get_holdings",
          "get_transactions",
          "get_cash_balance",
          "get_savings_plans",
          "get_price_alerts",
        ],
        serverInfo: {
          name: "Scalable Capital Broker Direct (DPoP GraphQL)",
          version: "2.0.0",
        },
      };
    } catch (graphErr: unknown) {
      const gErr = graphErr as ScalableRefreshError;
      console.error("Scalable DPoP GraphQL test error:", gErr);
      const isExplicitInvalidGrant =
        gErr?.isInvalidGrant === true ||
        gErr?.oauthError === "invalid_grant" ||
        gErr?.message?.toLowerCase().includes("invalid_grant");
      if (isExplicitInvalidGrant) {
        await markScalableExpiredIfTokenUnchanged(db, userId, config.refreshToken as string | undefined);
        throw new HttpsError(
          "unauthenticated",
          "Sessione Scalable Capital scaduta o revocata. Tocca 'Ricollega il conto' per aggiornare l'autorizzazione.",
        );
      }
      throw new HttpsError(
        "unavailable",
        sanitizeErrorForClient(gErr, "Errore di connessione con Scalable Capital."),
      );
    }
  }

  if (!isLegacyMcpEnabled()) {
    throw new HttpsError(
      "failed-precondition",
      "Usa il collegamento ufficiale con codice di verifica Scalable ('Collega').",
    );
  }

  const mcpToken = cleanToken || (typeof config?.apiToken === "string" ? config.apiToken : "");
  if (!mcpToken) {
    throw new HttpsError("invalid-argument", "Il token di autorizzazione è obbligatorio.");
  }

  const cleanUrl = (serverUrl || DEFAULT_SCALABLE_MCP_URL).trim();
  let client: Client | null = null;
  try {
    client = await createMcpClient(cleanUrl, mcpToken);
    const toolsResult = await client.listTools();

    await writeScalableConfig(db, userId, {
      enabled: true,
      apiToken: mcpToken,
      serverUrl: cleanUrl,
      status: "connected",
      lastTestedAt: new Date().toISOString(),
      sessionStartedAt: FieldValue.delete(),
      errorMessage: FieldValue.delete(),
    });

    return {
      success: true,
      mode: "live",
      message: "Connessione stabilita con successo al server Scalable Capital MCP!",
      tools: toolsResult.tools.map((t) => t.name),
      serverInfo: client.getServerVersion() || { name: "Scalable Capital MCP Server" },
    };
  } catch (error: unknown) {
    const err = error as Error;
    console.error("Scalable MCP test error:", err);
    throw new HttpsError(
      "unavailable",
      `Impossibile connettersi a Scalable Capital MCP: ${err.message || "Errore di comunicazione"}`,
    );
  } finally {
    if (client) {
      try {
        await client.close();
      } catch (e) {
        console.warn("Error closing client:", e);
      }
    }
  }
});

/**
 * Callable Function to proactively refresh the Scalable Capital session token.
 */
export const refreshScalableSession = onCall(
  async (request: CallableRequest<Record<string, never>>) => {
    const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
    const db = getFirestore();
    await enforceRateLimit(db, userId, "refreshScalableSession", { minIntervalMs: 3000 });

    const configSnap = await readScalableConfig(db, userId);
    if (!configSnap.exists) {
      throw new HttpsError("failed-precondition", "Integrazione Scalable Capital non configurata.");
    }

    const config = configSnap.data();
    if (!config || !config.refreshToken || !config.dpopPrivateKey || !config.dpopPublicKeyJwk) {
      throw new HttpsError("failed-precondition", "Credenziali o refresh token Scalable mancanti.");
    }

    const keyPair: ScalableKeyPair = {
      privateKey: config.dpopPrivateKey as string,
      publicJwk: config.dpopPublicKeyJwk as { kty: string; crv: string; x: string; y: string },
    };

    try {
      await refreshScalableToken(
        config.refreshToken as string,
        keyPair,
        userId,
        db,
        config.apiToken as string | undefined,
        config.idToken as string | undefined,
        config.sessionId as string | undefined,
      );

      return {
        success: true,
        message: "Sessione Scalable Capital rinnovata con successo.",
        refreshedAt: new Date().toISOString(),
      };
    } catch (e: unknown) {
      const refreshErr = e as ScalableRefreshError;
      console.error("[refreshScalableSession] Error refreshing session:", refreshErr);
      if (refreshErr?.isInvalidGrant || refreshErr?.oauthError === "invalid_grant") {
        await markScalableExpiredIfTokenUnchanged(db, userId, config.refreshToken as string | undefined);
        throw new HttpsError(
          "unauthenticated",
          "La sessione con Scalable Capital è scaduta o revocata. È necessario ripetere l'accesso.",
        );
      }
      throw new HttpsError(
        "unavailable",
        sanitizeErrorForClient(e, "Impossibile rinnovare la sessione Scalable. Riprova tra qualche istante."),
      );
    }
  },
);

/**
 * Callable Function to disconnect and completely purge Scalable Capital integration configuration.
 */
export const disconnectScalableAccount = onCall(
  async (request: CallableRequest<Record<string, never>>) => {
    const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
    const db = getFirestore();

    let revoked = false;
    try {
      const configSnap = await readScalableConfig(db, userId);
      const config = configSnap.data() || {};
      const keyPair = config.dpopPrivateKey && config.dpopPublicKeyJwk ? {
        privateKey: config.dpopPrivateKey as string,
        publicJwk: config.dpopPublicKeyJwk as ScalableKeyPair["publicJwk"],
      } : undefined;
      revoked = await revokeScalableCredentials(config.refreshToken, config.apiToken, keyPair);
    } catch (revokeErr) {
      console.warn("[disconnectScalableAccount] Revoca non riuscita:", revokeErr instanceof Error ? revokeErr.message : "errore");
    }

    const publicRef = scalablePublicConfigRef(db, userId);
    const privateDocs = await db
      .collection(`portfolios/${userId}/private`)
      .listDocuments()
      .catch(() => []);
    const results = await Promise.allSettled([
      ...privateDocs.map((d) => d.delete()),
      scalableSecretsRef(db, userId).delete(),
      scalablePendingAuthRef(db, userId).delete(),
      db.doc(`portfolios/${userId}/settings/scalable_device_auth_pending`).delete(),
      db.doc(`portfolios/${userId}/settings/scalable_savings_plans`).delete(),
      db.doc(`portfolios/${userId}/settings/scalable_price_alerts`).delete(),
      db.doc(`portfolios/${userId}/settings/scalable_cash_events`).delete(),
      db.doc(`portfolios/${userId}/settings/scalable_watchlist`).delete(),
      db.doc(`portfolios/${userId}/settings/scalable_portfolio_groups`).delete(),
      db.doc(`portfolios/${userId}/settings/scalable_tax_report`).delete(),
      db.doc(`portfolios/${userId}/settings/scalable_quotes`).delete(),
      db.doc(`portfolios/${userId}/settings/scalable_portfolio_chart`).delete(),
      publicRef.get().then((snap) => {
        if (!snap.exists) return;
        const keep = ["interestPlan", "interestRate", "includeCashInTotal"];
        const data = snap.data() || {};
        const preserved: Record<string, unknown> = { enabled: false, status: "disconnected", disconnectedAt: new Date().toISOString() };
        for (const k of keep) if (k in data) preserved[k] = data[k];
        return publicRef.set(preserved);
      }),
    ]);
    const failed = results.filter((r) => r.status === "rejected").length;
    if (failed > 0) {
      throw new HttpsError("internal", "Scollegamento incompleto: riprova tra qualche istante.");
    }

    return {
      success: true,
      revoked,
      message: revoked ?
        "Conto scollegato e accesso revocato presso Scalable." :
        "Conto scollegato. Per revocare l'accesso anche presso Scalable, rimuovilo dalle impostazioni di sicurezza del tuo account Scalable.",
    };
  },
);

/**
 * Sposta nel documento privato eventuali credenziali rimaste in quello pubblico.
 */
export const secureScalableConfig = onCall(async (request: CallableRequest<Record<string, never>>) => {
  const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
  await readScalableConfig(getFirestore(), userId);
  return { success: true };
});

/**
 * Elimina definitivamente tutti i dati Firestore dell'utente (incluso /private),
 * revoca best-effort eventuali token Scalable attivi e rimuove l'account Firebase Auth.
 */
export const deleteUserAccount = onCall(
  async (request: CallableRequest<{ confirm?: string }>) => {
    const userId = assertAuthorizedRequest(request, "Devi essere autenticato.");
    if (request.data?.confirm !== "DELETE") {
      throw new HttpsError("invalid-argument", "Conferma richiesta non valida.");
    }
    const db = getFirestore();
    try {
      const configSnap = await readScalableConfig(db, userId);
      const config = configSnap.data() || {};
      const keyPair = config.dpopPrivateKey && config.dpopPublicKeyJwk ? {
        privateKey: config.dpopPrivateKey as string,
        publicJwk: config.dpopPublicKeyJwk as ScalableKeyPair["publicJwk"],
      } : undefined;
      await revokeScalableCredentials(config.refreshToken, config.apiToken, keyPair);
    } catch {
      // Best-effort revocation before purging all user documents
    }

    await db.recursiveDelete(db.doc(`portfolios/${userId}`));
    await getAuth().deleteUser(userId);
    return { success: true };
  },
);
