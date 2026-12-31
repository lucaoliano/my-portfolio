import { Transaction } from '../types';
import { FxRates, sortForPosition } from './portfolioAggregator';
import { priceKey } from './historyBackfill';
import { isForeignManual } from './priceHistory';

/** Situazione alla fine di un giorno con operazioni, in euro */
interface GainState {
  date: string;
  /** Guadagno incassato con le vendite, dall'inizio */
  realized: number;
  /** Costo delle quote ancora in portafoglio */
  openCost: number;
}

export interface RealizedGains {
  states: GainState[];
  /** Guadagno incassato con tutte le vendite (senza commissioni e tasse, come il resto dei rendimenti) */
  realized: number;
  /** Costo delle quote vendute */
  soldCost: number;
  /** Vendite in valuta senza cambio: escluse */
  excludedSales: number;
  /** Con titoli in valuta il costo salvato nello storico usa altri cambi: non è confrontabile */
  hasForeign: boolean;
}

/** Posizioni come nei totali: stesso titolo in portafogli diversi = costi medi diversi */
export const byPortfolio = (t: Transaction) => `${t.symbol}__${t.portfolioId || 'default'}`;

/** Guadagni incassati con le vendite, al costo medio ponderato (lo stesso di calculatePosition). */
export const computeRealizedGains = (
  transactions: Transaction[],
  fxRates: FxRates = {},
  /** I punti ricostruiti dello storico uniscono i portafogli: per quelli si passa priceKey */
  keyOf: (t: Transaction) => string = byPortfolio
): RealizedGains => {
  const positions = new Map<string, Transaction[]>();
  transactions.forEach(t => positions.set(keyOf(t), [...(positions.get(keyOf(t)) ?? []), t]));

  const deltas = new Map<string, { realized: number; openCost: number }>();
  let realized = 0;
  let soldCost = 0;
  let excludedSales = 0;
  let hasForeign = false;

  positions.forEach(txs => {
    let quantity = 0;
    let cost = 0;
    let costEur: number | null = 0;
    sortForPosition(txs).forEach(t => {
      const qty = Number(t.quantity) || 0;
      const price = Number(t.purchasePrice) || 0;
      if (qty <= 0) return;
      const foreign = isForeignManual(t);
      if (foreign) hasForeign = true;
      const fx = !foreign ? 1 : t.fxRate && t.fxRate > 0 ? t.fxRate : null;
      const date = t.date.slice(0, 10);
      const day = deltas.get(date) ?? { realized: 0, openCost: 0 };
      deltas.set(date, day);

      if ((t.type || 'BUY') === 'BUY') {
        quantity += qty;
        cost += qty * price;
        costEur = costEur === null || fx === null ? null : costEur + qty * price * fx;
        day.openCost += qty * price * (fx ?? 1);
        return;
      }
      if (quantity <= 1e-9) return;
      const sold = Math.min(qty, quantity);
      const share = sold / quantity;
      // Cambi dei giorni delle operazioni; se ne manca uno, quello attuale su tutto (come nei totali)
      const now = foreign ? fxRates[t.currency!.toUpperCase()] ?? null : 1;
      let gain: number | null = null;
      let costOfSold = 0;
      if (costEur !== null && fx !== null) {
        costOfSold = costEur * share;
        gain = sold * price * fx - costOfSold;
      } else if (now !== null) {
        costOfSold = cost * share * now;
        gain = sold * price * now - costOfSold;
      }
      if (gain === null) excludedSales += 1;
      else {
        realized += gain;
        soldCost += costOfSold;
        day.realized += gain;
      }
      day.openCost -= costEur !== null ? costEur * share : cost * share;
      cost -= cost * share;
      if (costEur !== null) costEur -= costEur * share;
      quantity -= sold;
    });
  });

  let totalRealized = 0;
  let totalOpen = 0;
  const states = Array.from(deltas.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, d]) => ({ date, realized: (totalRealized += d.realized), openCost: (totalOpen += d.openCost) }));
  return { states, realized, soldCost, excludedSales, hasForeign };
};

/** Giorni entro cui una vendita può essere arrivata nell'app dopo la fotografia del portafoglio */
const LATE_SYNC_DAYS = 7;

const daysBetween = (from: string, to: string) => (Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400000;

/**
 * Guadagno incassato fino al giorno di un punto dello storico.
 * Una fotografia salvata prima che la vendita arrivasse nell'app contiene ancora le quote vendute: contare anche
 * l'incasso darebbe un picco finto. Si riconosce dal costo salvato, uguale a quello di prima della vendita.
 */
export const realizedAt = (gains: RealizedGains, date: string, savedCost?: number): number => {
  let last = gains.states.length - 1;
  while (last >= 0 && gains.states[last].date > date) last--;
  if (last < 0) return 0;
  if (savedCost === undefined || gains.hasForeign) return gains.states[last].realized;
  let best = last;
  for (let i = last; i >= 0 && daysBetween(gains.states[i].date, date) <= LATE_SYNC_DAYS; i--) {
    // Lo stato prima di un'operazione recente è plausibile quanto quello dopo: vince il costo più vicino
    const before = i > 0 ? gains.states[i - 1].openCost : 0;
    if (Math.abs(before - savedCost) < Math.abs(gains.states[best].openCost - savedCost) - 0.01) best = i - 1;
    if (best < 0) return 0;
  }
  return gains.states[best].realized;
};

const openCostAt = (gains: RealizedGains, date: string): number =>
  gains.states.filter(s => s.date <= date).pop()?.openCost ?? 0;

/** Le due versioni che servono al grafico: per i giorni registrati e per quelli ricostruiti */
export const realizedForHistory = (
  transactions: Transaction[],
  fxRates: FxRates,
  /** Con anche i passaggi di conto: i giorni salvati quando venivano contati hanno quel costo, e quell'incasso */
  withTransfers: Transaction[] = transactions
) => {
  const gainsOf = (txs: Transaction[]) => ({
    recorded: computeRealizedGains(txs, fxRates),
    rebuilt: computeRealizedGains(txs, fxRates, priceKey),
  });
  const current = gainsOf(transactions);
  const former = withTransfers.length === transactions.length ? null : gainsOf(withTransfers);
  return {
    total: current.recorded,
    at: (p: { date: string; costBasis: number; backfilled?: boolean }) => {
      const kind = p.backfilled ? 'rebuilt' : 'recorded';
      const distance = (g: RealizedGains) => Math.abs(openCostAt(g, p.date) - p.costBasis);
      const gains = former && distance(former[kind]) < distance(current[kind]) - 0.01 ? former[kind] : current[kind];
      return realizedAt(gains, p.date, p.backfilled ? undefined : p.costBasis);
    },
  };
};
