import { Transaction } from '../types';

/**
 * Movimenti da mostrare dopo un cambio di deposito Scalable: toglie solo quelli marcati con un deposito
 * diverso da quello sincronizzato. Non usarla per i calcoli fiscali, che richiedono tutti i movimenti.
 */
export function transactionsOfSyncedDeposit<T extends Pick<Transaction, 'scalablePortfolioId'>>(
  transactions: T[],
  syncedPortfolioId: string | undefined,
): T[] {
  if (!syncedPortfolioId) return transactions;
  return transactions.filter(t => !t.scalablePortfolioId || t.scalablePortfolioId === syncedPortfolioId);
}
