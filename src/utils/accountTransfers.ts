import { Transaction } from '../types';

const EPS = 1e-6;
/** Differenza di controvalore ammessa tra le due registrazioni: solo arrotondamenti */
const AMOUNT_TOLERANCE = 0.02;

const isSell = (t: Transaction) => t.type === 'SELL';
const qtyOf = (t: Transaction) => Number(t.quantity) || 0;
const dayOf = (t: Transaction) => t.date.slice(0, 10);
const positionKey = (t: Transaction) => `${(t.isin || t.symbol).toUpperCase()}__${t.portfolioId || 'default'}`;
const isFree = (t: Transaction) => !(Number(t.fee) > 0) && !(Number(t.taxes) > 0);

/**
 * Passaggi di conto registrati da Scalable (es. dal conto tedesco a quello italiano) come vendita e riacquisto.
 * Non sono operazioni: chi le conta raddoppia il capitale investito, sposta il prezzo medio e crea una minusvalenza
 * che non esiste. Si riconoscono solo se tutto coincide: stesso titolo, giorno, quote e controvalore, nessun costo.
 * Una vera vendita con riacquisto ha due prezzi diversi. Non si chiede che le quote risultino già possedute:
 * l'acquisto originale può avere un altro codice o stare in un altro portafoglio dell'app.
 */
const transferLegs = (transactions: Transaction[]): Set<Transaction> => {
  const legs = new Set<Transaction>();
  const candidates = transactions.filter(t => t.source === 'scalable_mcp' && qtyOf(t) > 0 && isFree(t));
  candidates.filter(isSell).forEach(sell => {
    const key = positionKey(sell);
    const day = dayOf(sell);
    const buy = candidates.find(t =>
      !isSell(t) && !legs.has(t) && positionKey(t) === key && dayOf(t) === day
      && Math.abs(qtyOf(t) - qtyOf(sell)) < EPS
      && Math.abs(Number(t.purchasePrice) - Number(sell.purchasePrice)) * qtyOf(sell) < AMOUNT_TOLERANCE
    );
    if (!buy) return;
    legs.add(sell);
    legs.add(buy);
  });
  return legs;
};

/** Transazioni da usare nei calcoli: senza i passaggi di conto, che non cambiano quote né costo */
export const withoutAccountTransfers = (transactions: Transaction[]): Transaction[] => {
  const legs = transferLegs(transactions);
  return legs.size === 0 ? transactions : transactions.filter(t => !legs.has(t));
};
