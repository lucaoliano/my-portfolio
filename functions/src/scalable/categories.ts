/** Valori scritti dalle sync precedenti come "categoria": tipi di strumento, non classi di attivo */
const LEGACY_SYNC_CATEGORIES = new Set(["ETF", "Cripto", "Azioni"]);

/**
 * Deduce la classe di attivo dal tipo di strumento Scalable e dal nome.
 * Un ETF può essere azionario, obbligazionario o monetario: il tipo da solo non basta.
 * null = non si capisce: meglio lasciare il campo vuoto che indovinare.
 */
export function deriveAssetClass(type: unknown, name: unknown): string | null {
  const t = String(type || "").toUpperCase();
  const n = String(name || "").toUpperCase();
  if (t.includes("CRYPTO")) return "Criptovalute";
  if (t.includes("BOND")) return "Obbligazioni";
  if (/MONEY MARKET|OVERNIGHT|€STR|\bESTR\b|ULTRA ?SHORT|\bCASH\b|MONETAR/.test(n)) return "Liquidità";
  if (t.includes("ETC") || t.includes("COMMODIT") ||
    /\bGOLD\b|\bSILVER\b|\bPLATINUM\b|PHYSICAL|COMMODIT|PRECIOUS|\bORO\b/.test(n)) {
    return "Materie prime";
  }
  if (/\bBONDS?\b|TREASURY|\bGOVT\b|GOVERNMENT|AGGREGATE|CORPORATE|\bCORP\b|INFLATION|OBBLIGAZ/.test(n)) {
    return "Obbligazioni";
  }
  if (t.includes("ETF") || t.includes("FUND") || t.includes("STOCK") || t.includes("EQUITY") || t.includes("SHARE")) {
    return "Azioni";
  }
  return null;
}

/**
 * La proposta di Scalable riempie solo un campo vuoto (o una sua proposta precedente):
 * una scelta fatta dall'utente non viene mai sovrascritta.
 */
export function scalableCategoryUpdate(
  existing: FirebaseFirestore.DocumentData | undefined,
  derived: string | null,
): { category: string; categorySource: "scalable" } | Record<string, never> {
  if (!derived) return {};
  const current = existing?.category as string | undefined;
  const source = existing?.categorySource as string | undefined;
  if (source === "user") return {};
  const replaceable = !current ||
    source === "scalable" ||
    (!source && LEGACY_SYNC_CATEGORIES.has(current));
  if (!replaceable || (current === derived && source === "scalable")) return {};
  return { category: derived, categorySource: "scalable" };
}

export function mapScalableInstrumentCategory(type: unknown): string {
  const t = String(type || "").toUpperCase();
  if (t.includes("CRYPTO")) return "Cripto";
  if (t.includes("BOND")) return "Obbligazioni";
  if (t.includes("ETF")) return "ETF";
  return "Azioni";
}
