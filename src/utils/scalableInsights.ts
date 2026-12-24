import { ScalableMcpConfig, ScalablePerformanceEntry } from '../types';

export type PerformanceGranularity = 'yearly' | 'quarterly' | 'monthly';

const MONTHS = ['Gennaio', 'Febbraio', 'Marzo', 'Aprile', 'Maggio', 'Giugno', 'Luglio', 'Agosto', 'Settembre', 'Ottobre', 'Novembre', 'Dicembre'];

/** "2025", "2° trim. 2025" o "Marzo 2025" */
export const performanceLabel = (entry: ScalablePerformanceEntry, granularity: PerformanceGranularity): string => {
  if (granularity === 'yearly' || !entry.period) return String(entry.year);
  if (granularity === 'quarterly') return `${entry.period}° trim. ${entry.year}`;
  return `${MONTHS[entry.period - 1]} ${entry.year}`;
};

/** "2045-06" -> "giugno 2045" */
export const monthYear = (value: string): string => {
  const match = /^(\d{4})-(\d{2})$/.exec(value);
  const month = match ? MONTHS[Number(match[2]) - 1] : undefined;
  return match && month ? `${month.toLowerCase()} ${match[1]}` : value;
};

/** true se il periodo non è ancora concluso: il rendimento è provvisorio */
export const isPeriodInProgress = (
  entry: ScalablePerformanceEntry,
  granularity: PerformanceGranularity,
  now = new Date()
): boolean => {
  if (entry.year !== now.getFullYear()) return false;
  if (granularity === 'yearly') return true;
  const month = now.getMonth();
  return entry.period === (granularity === 'monthly' ? month + 1 : Math.floor(month / 3) + 1);
};

/** Valore in euro di portafogli Wealth e conti previdenza; quelli senza valutazione non contano */
export const scalableOtherAccountsTotal = (
  config: Pick<ScalableMcpConfig, 'wealthPortfolios' | 'retirementAccounts'> | null | undefined
): number => {
  const wealth = (config?.wealthPortfolios ?? []).reduce((sum, p) => sum + (p.valuation ?? 0), 0);
  const retirement = (config?.retirementAccounts ?? [])
    .filter(a => (a.currency ?? 'EUR') === 'EUR')
    .reduce((sum, a) => sum + (a.valuation ?? 0), 0);
  return Math.round((wealth + retirement) * 100) / 100;
};
