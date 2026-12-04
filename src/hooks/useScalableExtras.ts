import { useEffect, useState, useCallback } from 'react';
import { doc, onSnapshot } from 'firebase/firestore';
import { db } from '../config/firebase';
import {
  ScalableCashEventsDoc,
  ScalablePortfolioChartSeries,
  ScalablePortfolioGroup,
  ScalablePortfolioGroupsDoc,
  ScalableWatchlistDoc,
  ScalableWatchlistItem,
} from '../types';
import { fetchScalablePortfolioChart, fetchScalableWatchlist } from '../services/scalableMcp';

export interface ScalablePortfolioChartDoc {
  portfolioId?: string | null;
  series?: ScalablePortfolioChartSeries[];
  updatedAt?: string;
}

export const useScalablePortfolioChart = (userId: string | undefined) => {
  const [chartDoc, setChartDoc] = useState<ScalablePortfolioChartDoc | null>(null);

  useEffect(() => {
    if (!userId) {
      const t = setTimeout(() => setChartDoc(null), 0);
      return () => clearTimeout(t);
    }
    return onSnapshot(
      doc(db, `portfolios/${userId}/settings/scalable_portfolio_chart`),
      (snap) => {
        setChartDoc(snap.exists() ? (snap.data() as ScalablePortfolioChartDoc) : null);
      },
      (err) => console.warn('Error listening to Scalable portfolio chart:', err),
    );
  }, [userId]);

  return chartDoc;
};

export const useScalableExtras = (userId: string | undefined) => {
  const [watchlist, setWatchlist] = useState<ScalableWatchlistItem[]>([]);
  const [refreshingWatchlist, setRefreshingWatchlist] = useState(false);
  const [portfolioGroups, setPortfolioGroups] = useState<ScalablePortfolioGroup[]>([]);
  const [cashEvents, setCashEvents] = useState<ScalableCashEventsDoc | null>(null);
  const [manualPortfolioChart, setManualPortfolioChart] = useState<ScalablePortfolioChartSeries[] | null>(null);
  const [loadingChart, setLoadingChart] = useState(false);
  const chartDoc = useScalablePortfolioChart(userId);

  useEffect(() => {
    if (!userId) {
      const t = setTimeout(() => {
        setWatchlist([]);
        setPortfolioGroups([]);
        setCashEvents(null);
        setManualPortfolioChart(null);
      }, 0);
      return () => clearTimeout(t);
    }

    const unsubWatchlist = onSnapshot(
      doc(db, `portfolios/${userId}/settings/scalable_watchlist`),
      (snap) => {
        setWatchlist(snap.exists() ? ((snap.data() as ScalableWatchlistDoc).items || []) : []);
      },
      (err) => console.warn('Error listening to Scalable watchlist:', err),
    );

    const unsubGroups = onSnapshot(
      doc(db, `portfolios/${userId}/settings/scalable_portfolio_groups`),
      (snap) => {
        setPortfolioGroups(snap.exists() ? ((snap.data() as ScalablePortfolioGroupsDoc).groups || []) : []);
      },
      (err) => console.warn('Error listening to Scalable portfolio groups:', err),
    );

    const unsubCash = onSnapshot(
      doc(db, `portfolios/${userId}/settings/scalable_cash_events`),
      (snap) => {
        setCashEvents(snap.exists() ? (snap.data() as ScalableCashEventsDoc) : null);
      },
      (err) => console.warn('Error listening to Scalable cash events:', err),
    );

    return () => {
      unsubWatchlist();
      unsubGroups();
      unsubCash();
    };
  }, [userId]);

  const refreshWatchlist = useCallback(async () => {
    if (!userId) return;
    setRefreshingWatchlist(true);
    try {
      const items = await fetchScalableWatchlist(true);
      setWatchlist(items);
    } finally {
      setRefreshingWatchlist(false);
    }
  }, [userId]);

  const loadPortfolioChart = useCallback(async () => {
    if (!userId) return;
    setLoadingChart(true);
    try {
      const series = await fetchScalablePortfolioChart();
      setManualPortfolioChart(series);
    } finally {
      setLoadingChart(false);
    }
  }, [userId]);

  const portfolioChart = manualPortfolioChart ?? chartDoc?.series ?? [];

  return {
    watchlist,
    refreshingWatchlist,
    refreshWatchlist,
    portfolioGroups,
    cashEvents,
    portfolioChart,
    loadingChart,
    loadPortfolioChart,
  };
};
