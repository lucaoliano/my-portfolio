import { useEffect, useMemo, useState } from 'react';
import { Transaction } from '../types';
import type { WeeklySeries } from '../services/yahooFinance';
import { fetchCloses, fetchDailyYear } from '../services/historicalPrices';
import { backfillSymbols } from '../utils/historyBackfill';

const shiftDateKey = (dateStr: string, deltaDays: number) => {
  const d = new Date(`${dateStr.slice(0, 10)}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
};

const oneYearAgoKey = () => {
  const d = new Date();
  d.setDate(d.getDate() - 365);
  return d.toISOString().slice(0, 10);
};

const mergeSeries = (
  weekly: Record<string, WeeklySeries>,
  daily: Record<string, WeeklySeries>
): Record<string, WeeklySeries> => {
  const keys = new Set([...Object.keys(weekly), ...Object.keys(daily)]);
  const merged: Record<string, WeeklySeries> = {};
  for (const k of keys) {
    const dPts = daily[k]?.points ?? [];
    const wPts = weekly[k]?.points ?? [];
    const firstDaily = dPts[0]?.date;
    const prefix = firstDaily ? wPts.filter(p => p.date < firstDaily) : wPts;
    merged[k] = {
      currency: daily[k]?.currency ?? weekly[k]?.currency ?? null,
      points: [...prefix, ...dPts],
    };
  }
  return merged;
};

/**
 * Prezzi storici per il rendimento per periodo. Si scaricano solo quando servono (`enabled`),
 * cioè quando l'utente sceglie un periodo diverso da Oggi / Totale; poi restano in memoria per la giornata.
 */
export const usePeriodSeries = (transactions: Transaction[], enabled: boolean, sinceDate?: string | null) => {
  const symbols = useMemo(() => backfillSymbols(transactions).sort(), [transactions]);
  const needsWeekly = Boolean(sinceDate && sinceDate < oneYearAgoKey());
  const key = `${symbols.join(',')}|${needsWeekly ? sinceDate : '1y'}`;
  const [state, setState] = useState<{ key: string; series: Record<string, WeeklySeries> | null; error: boolean }>({ key: '', series: null, error: false });

  useEffect(() => {
    if (!enabled || symbols.length === 0) return;
    let cancelled = false;
    const load = needsWeekly && sinceDate
      ? Promise.all([fetchCloses(symbols, shiftDateKey(sinceDate, -7), '1wk'), fetchDailyYear(symbols)]).then(([w, d]) => mergeSeries(w, d))
      : fetchDailyYear(symbols);
    load
      .then(series => { if (!cancelled) setState({ key, series, error: false }); })
      .catch(err => {
        console.warn('Prezzi storici non disponibili:', err);
        if (!cancelled) setState({ key, series: null, error: true });
      });
    return () => { cancelled = true; };
  }, [enabled, key, symbols, needsWeekly, sinceDate]);

  const current = state.key === key;
  return {
    series: current ? state.series : null,
    loading: enabled && symbols.length > 0 && !current,
    error: current && state.error,
  };
};
