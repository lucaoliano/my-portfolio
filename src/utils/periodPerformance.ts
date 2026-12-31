import { Transaction } from '../types';
import type { WeeklySeries } from '../services/yahooFinance';
import { priceKey } from './historyBackfill';
import { isForeignManual as isForeign, makePriceAt } from './priceHistory';
import type { AggregatedAsset } from '../types';

export { makePriceAt };

/** Periodi come nella schermata Performance di Scalable ("1G" usa la variazione di oggi già calcolata). */
export type ScalablePeriodKey = '1S' | '1M' | 'YTD' | '1A' | 'MAX';
export type PeriodKey = ScalablePeriodKey | '6M' | 'ALL';

export const PERIODS: { key: ScalablePeriodKey; label: string; spoken: string }[] = [
  { key: '1S', label: '1S', spoken: 'ultima settimana' },
  { key: '1M', label: '1M', spoken: 'ultimo mese' },
  { key: 'YTD', label: 'YTD', spoken: 'da inizio anno' },
  { key: '1A', label: '1A', spoken: 'ultimo anno' },
  { key: 'MAX', label: 'MAX', spoken: "dall'inizio" },
];

const dateKey = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const shiftDateKey = (dateStr: string, deltaDays: number) => {
  const d = new Date(`${dateStr.slice(0, 10)}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
};

/** Stesso giorno di N mesi fa; se quel mese è più corto, il suo ultimo giorno (31 dic → 30 nov, non 1 dic) */
const monthsBefore = (d: Date, months: number): Date => {
  const lastDay = new Date(d.getFullYear(), d.getMonth() - months + 1, 0).getDate();
  return new Date(d.getFullYear(), d.getMonth() - months, Math.min(d.getDate(), lastDay));
};

/** Giorno di riferimento iniziale: il valore di partenza è quello alla chiusura di quel giorno. */
export const periodStart = (key: PeriodKey, today = new Date(), firstTransactionDate?: string): string => {
  const d = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  switch (key) {
    case '1S': d.setDate(d.getDate() - 7); break;
    case '1M': return dateKey(monthsBefore(d, 1));
    case '6M': return dateKey(monthsBefore(d, 6));
    case 'YTD': return `${today.getFullYear() - 1}-12-31`;
    case '1A': return dateKey(monthsBefore(d, 12));
    case 'MAX':
    case 'ALL': return shiftDateKey(firstTransactionDate || dateKey(d), -1);
  }
  return dateKey(d);
};

export interface PeriodResult {
  /** Guadagno in euro nel periodo: valore finale − valore iniziale − versamenti netti */
  gain: number;
  /** Rendimento ponderato per il tempo (TWR), in percentuale: i versamenti non lo influenzano */
  percent: number | null;
  /** Guadagno su valore iniziale + acquisti del periodo, in percentuale; dall'inizio è il rendimento totale sul capitale investito */
  percentOnCapital: number | null;
  /** Titoli inclusi nel calcolo, su quanti ne servivano */
  coverage: { withData: number; total: number };
}

const flowEur = (t: Transaction, priceAt: (d: string) => number | null): number | null => {
  const qty = Number(t.quantity) || 0;
  const price = Number(t.purchasePrice) || 0;
  let fx = 1;
  if (isForeign(t)) {
    if (t.fxRate && t.fxRate > 0) fx = t.fxRate;
    else {
      // Senza cambio dell'operazione si usa quello di chiusura del giorno (dedotto dal prezzo storico)
      const eur = priceAt(t.date.slice(0, 10));
      if (eur === null || price <= 0) return null;
      return ((t.type || 'BUY') === 'SELL' ? -1 : 1) * qty * eur;
    }
  }
  return ((t.type || 'BUY') === 'SELL' ? -1 : 1) * qty * price * fx;
};

/**
 * Rendimento di un insieme di transazioni tra la chiusura di `start` e adesso.
 * Il TWR spezza il periodo a ogni giorno con acquisti o vendite e concatena i rendimenti dei sotto-periodi:
 * un versamento del PAC cambia il guadagno in euro ma non la percentuale.
 * Un titolo senza prezzi storici resta fuori ed è contato nella copertura.
 */
export function computePeriodPerformance(
  transactions: Transaction[],
  series: Record<string, WeeklySeries>,
  /** Prezzo attuale in euro per quota, per chiave di prezzo (ISIN per Scalable, ticker altrimenti) */
  nowEurByKey: Record<string, number | null>,
  start: string,
  today = dateKey(new Date())
): PeriodResult | null {
  const byKey = new Map<string, Transaction[]>();
  transactions.forEach(t => byKey.set(priceKey(t), [...(byKey.get(priceKey(t)) ?? []), t]));

  const qtyAt = (txs: Transaction[], date: string) =>
    txs.filter(t => t.date.slice(0, 10) <= date).reduce((q, t) => q + ((t.type || 'BUY') === 'SELL' ? -1 : 1) * (Number(t.quantity) || 0), 0);

  // Solo i titoli coinvolti nel periodo: posseduti all'inizio o mossi durante
  const relevant = Array.from(byKey.entries()).filter(([, txs]) =>
    qtyAt(txs, start) > 1e-9 || txs.some(t => t.date.slice(0, 10) > start)
  );
  if (relevant.length === 0) return null;

  type Asset = { txs: Transaction[]; priceAt: (d: string) => number | null; nowEur: number | null };
  const usable: Asset[] = [];
  for (const [key, txs] of relevant) {
    const nowEur = nowEurByKey[key] ?? null;
    const priceAt = makePriceAt(txs, series, key, nowEur, today);
    const heldNow = qtyAt(txs, today) > 1e-9;
    const flowDates = txs.map(t => t.date.slice(0, 10)).filter(d => d > start);
    const needs = [...(qtyAt(txs, start) > 1e-9 ? [start] : []), ...flowDates];
    const ok = needs.every(d => priceAt(d) !== null)
      && (!heldNow || nowEur !== null)
      && txs.filter(t => t.date.slice(0, 10) > start).every(t => flowEur(t, priceAt) !== null);
    if (ok) usable.push({ txs, priceAt, nowEur });
  }
  const coverage = { withData: usable.length, total: relevant.length };
  if (usable.length === 0) return { gain: 0, percent: null, percentOnCapital: null, coverage };

  const valueAt = (date: string) => usable.reduce((v, a) => {
    const q = qtyAt(a.txs, date);
    return q > 1e-9 ? v + q * (a.priceAt(date) ?? 0) : v;
  }, 0);
  const flowsOn = (date: string) => usable.reduce((f, a) =>
    f + a.txs.filter(t => t.date.slice(0, 10) === date).reduce((s, t) => s + (flowEur(t, a.priceAt) ?? 0), 0), 0);

  const startValue = valueAt(start);
  const flowDates = Array.from(new Set(usable.flatMap(a => a.txs.map(t => t.date.slice(0, 10)).filter(d => d > start)))).sort();

  let growth = 1;
  let prev = startValue;
  let netFlows = 0;
  for (const d of flowDates) {
    const f = flowsOn(d);
    const v = valueAt(d);
    netFlows += f;
    if (prev > 0) growth *= (v - f) / prev;
    else if (f > 0) growth *= v / f; // primo ingresso: dal prezzo pagato alla chiusura del giorno
    prev = v;
  }
  const nowValue = usable.reduce((v, a) => {
    const q = qtyAt(a.txs, today);
    return q > 1e-9 ? v + q * (a.nowEur ?? 0) : v;
  }, 0);
  if (prev > 0) growth *= nowValue / prev;

  // Le vendite non riducono il capitale: conta tutto quello che è stato comprato, come nel rendimento totale
  const purchases = usable.reduce((sum, a) => sum + a.txs
    .filter(t => t.date.slice(0, 10) > start && (t.type || 'BUY') === 'BUY')
    .reduce((s, t) => s + (flowEur(t, a.priceAt) ?? 0), 0), 0);
  const capital = startValue + purchases;
  const gain = nowValue - startValue - netFlows;

  const exposed = startValue > 0 || netFlows !== 0 || flowDates.length > 0;
  return {
    gain,
    percent: exposed && isFinite(growth) ? (growth - 1) * 100 : null,
    percentOnCapital: capital > 0 ? (gain / capital) * 100 : null,
    coverage,
  };
}

/** Prezzo attuale in euro per quota, per chiave di prezzo (ISIN per Scalable, ticker altrimenti) */
export const nowEurByPriceKey = (assets: AggregatedAsset[], transactions: Transaction[]): Record<string, number | null> => {
  const map: Record<string, number | null> = {};
  assets.forEach(a => {
    const price = a.hasPrice && a.valueInBase != null && a.totalQuantity > 0 ? a.valueInBase / a.totalQuantity : null;
    transactions.filter(t => t.symbol === a.symbol).forEach(t => { map[priceKey(t)] = price; });
  });
  return map;
};
