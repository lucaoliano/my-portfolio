import { ScalableMcpConfig } from '../types';
import { scalableOtherAccountsTotal } from './scalableInsights';

export type NetWorthKey = 'securities' | 'cash' | 'fixedTerm' | 'wealth' | 'retirement';

export const NET_WORTH_LABELS: Record<NetWorthKey, string> = {
  securities: 'Titoli',
  cash: 'Liquidità',
  fixedTerm: 'Vincolati',
  wealth: 'Wealth',
  retirement: 'Previdenza',
};

export interface NetWorth {
  total: number;
  /** Solo le componenti diverse da zero */
  parts: { key: NetWorthKey; label: string; value: number; percent: number | null }[];
  /** Cosa resta fuori dal totale, e perché */
  notes: string[];
  /** false = ci sono solo titoli: il patrimonio coincide con il bilancio */
  visible: boolean;
}

const cents = (value: number) => Math.round(value * 100) / 100;

/**
 * Patrimonio complessivo. Le voci non si sovrappongono: `cashBalance` è il conto più Overnight,
 * i vincolati, i portafogli Wealth e la previdenza sono conti a parte dal deposito titoli.
 * Un valore mancante o non in euro resta fuori e viene dichiarato, mai stimato.
 */
export function calculateNetWorth(
  securities: number,
  config: Pick<ScalableMcpConfig, 'cashBalance' | 'fixedTermBalance' | 'wealthPortfolios' | 'retirementAccounts'> | null | undefined,
  excludedSecurities = 0,
): NetWorth {
  const notes: string[] = [];
  if (excludedSecurities > 0) {
    notes.push(excludedSecurities === 1
      ? '1 titolo senza cambio non è compreso'
      : `${excludedSecurities} titoli senza cambio non sono compresi`);
  }
  if (config && config.cashBalance === undefined) notes.push('Liquidità non disponibile');
  for (const portfolio of config?.wealthPortfolios ?? []) {
    if (portfolio.valuation === undefined) notes.push(`${portfolio.name}: valore non disponibile`);
  }
  for (const account of config?.retirementAccounts ?? []) {
    const currency = account.currency ?? 'EUR';
    if (account.valuation === undefined) {
      notes.push(`${account.name}: ${account.opening ? 'in apertura, ancora senza saldo' : 'valore non disponibile'}`);
    } else if (currency !== 'EUR') {
      notes.push(`${account.name}: in ${currency}, non sommato`);
    }
  }

  const values: Record<NetWorthKey, number> = {
    securities: cents(securities),
    cash: cents(config?.cashBalance ?? 0),
    fixedTerm: cents(config?.fixedTermBalance ?? 0),
    wealth: scalableOtherAccountsTotal({ wealthPortfolios: config?.wealthPortfolios }),
    retirement: scalableOtherAccountsTotal({ retirementAccounts: config?.retirementAccounts }),
  };
  const keys = (Object.keys(values) as NetWorthKey[]).filter(k => values[k] !== 0);
  const total = cents(keys.reduce((sum, k) => sum + values[k], 0));

  return {
    total,
    parts: keys.map(key => ({
      key,
      label: NET_WORTH_LABELS[key],
      value: values[key],
      percent: total > 0 ? (values[key] / total) * 100 : null,
    })),
    notes,
    visible: keys.some(k => k !== 'securities'),
  };
}

/** Una frase che lega il patrimonio al numero in cima alla panoramica. */
export function netWorthExplanation(netWorth: NetWorth, cashInBalance: boolean): string {
  const base = cashInBalance ? 'il Bilancio totale (titoli e liquidità)' : 'il valore dei titoli';
  const added = netWorth.parts
    .filter(p => p.key !== 'securities' && !(cashInBalance && p.key === 'cash'))
    .map(p => p.label.toLowerCase().replace('wealth', 'Wealth'));
  if (added.length === 0) return `È ${base}, diviso per voce.`;
  const list = added.length === 1 ? added[0] : `${added.slice(0, -1).join(', ')} e ${added[added.length - 1]}`;
  return `Comprende ${base} più ${list}.`;
}
