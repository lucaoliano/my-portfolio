import type { CandlePoint } from '../services/yahooFinance';

/**
 * Riporta le candele Yahoo sul livello di prezzo mostrato in app (es. conversione borsa),
 * mantenendo intatte le proporzioni OHLC. Per dati Scalable nativi non applica scaling.
 */
export const scaleCandles = (
  candles: CandlePoint[],
  currentPrice: number | null,
  source: 'scalable' | 'yahoo' | null
): CandlePoint[] => {
  if (candles.length === 0) return [];
  if (source === 'scalable' || !currentPrice || currentPrice <= 0) return candles;
  const latestClose = candles[candles.length - 1].close;
  if (!latestClose || latestClose <= 0) return candles;
  const scale = currentPrice / latestClose;
  if (Math.abs(scale - 1) < 1e-6) return candles;
  return candles.map(c => ({
    ...c,
    open: c.open * scale,
    high: c.high * scale,
    low: c.low * scale,
    close: c.close * scale,
  }));
};

/**
 * Raggruppa le candele OHLC in al più `maxBars` barre mantenendo open/high/low/close corretti
 * così il grafico resta leggibile anche su 1A o MAX.
 */
export const bucketCandles = (candles: CandlePoint[], maxBars = 48): CandlePoint[] => {
  if (candles.length <= maxBars || maxBars <= 0) return candles;
  const step = candles.length / maxBars;
  const out: CandlePoint[] = [];
  for (let i = 0; i < maxBars; i++) {
    const startIdx = Math.floor(i * step);
    const endIdx = i === maxBars - 1 ? candles.length : Math.floor((i + 1) * step);
    if (endIdx <= startIdx) continue;
    const slice = candles.slice(startIdx, endIdx);
    let high = -Infinity;
    let low = Infinity;
    for (const bar of slice) {
      if (bar.high > high) high = bar.high;
      if (bar.low < low) low = bar.low;
    }
    out.push({
      time: slice[0].time,
      endTime: slice[slice.length - 1].endTime,
      open: slice[0].open,
      high,
      low,
      close: slice[slice.length - 1].close,
    });
  }
  return out;
};
