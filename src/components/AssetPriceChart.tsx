import React, { useEffect, useMemo, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Pressable,
  LayoutChangeEvent,
  ActivityIndicator,
} from 'react-native';
import Svg, { Path, Line, Circle, Rect } from 'react-native-svg';
import { useAppTheme } from '../theme/ThemeContext';
import { ThemeColors, withAlpha } from '../theme/colors';
import { formatDate, formatNumber } from '../utils/formatters';
import type {
  CandlesticksSeries,
  CandleRangeKey,
  ScalableQuoteSource,
  WeeklySeries,
} from '../services/yahooFinance';
import {
  fetchCandlesticks,
  fetchCloses,
  fetchDailyYear,
  fetchWeeklyFiveYears,
} from '../services/historicalPrices';
import { bucketCandles, scaleCandles } from '../utils/candlesticks';

type ChartMode = 'line' | 'candles';
type Range = CandleRangeKey;

const RANGES: { key: Range; spoken: string }[] = [
  { key: '1G', spoken: 'oggi' },
  { key: '1S', spoken: 'in una settimana' },
  { key: '1M', spoken: 'in un mese' },
  { key: 'YTD', spoken: 'da inizio anno' },
  { key: '1A', spoken: 'in un anno' },
  { key: 'MAX', spoken: "dall'inizio" },
];

const QUOTE_SOURCES: { key: ScalableQuoteSource; label: string }[] = [
  { key: 'CONSOLIDATED', label: 'Consolidato' },
  { key: 'MUNC', label: 'gettex' },
  { key: 'SEIX', label: 'EIX' },
];

const ISIN_REGEX = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;

const shiftDateKey = (dateStr: string, deltaDays: number) => {
  const d = new Date(`${dateStr.slice(0, 10)}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
};

const daysAgoKey = (days: number) => {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return dateKey(d);
};

const ytdStartKey = () => `${new Date().getFullYear() - 1}-12-31`;

const LINE_HEIGHT = 96;
const CANDLE_HEIGHT = 132;
const PAD = 6;

const dateKey = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const monthsAgoKey = (months: number) => {
  const d = new Date();
  d.setMonth(d.getMonth() - months);
  return dateKey(d);
};

const formatCandleTime = (iso: string, range: Range): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  if (range === '1G') {
    return `${formatDate(iso.slice(0, 10))} ${d.toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' })}`;
  }
  return formatDate(iso.slice(0, 10));
};

interface AssetPriceChartProps {
  /** Simbolo con cui chiedere lo storico (ISIN per i titoli Scalable) */
  priceKey: string;
  /** Eventuale ISIN esplicito per interrogare Scalable anche se priceKey è un ticker Yahoo */
  isin?: string | null;
  /** True se Scalable Capital è collegato */
  scalableConnected?: boolean;
  /** Prezzo attuale nella valuta mostrata: lo storico Yahoo viene riportato a questo livello */
  currentPrice: number | null;
  currencySymbol: string;
  /** Prezzo medio di carico, se il titolo è ancora in portafoglio */
  averagePrice: number | null;
  /** Date (YYYY-MM-DD) degli acquisti */
  purchaseDates: string[];
  /** Variazione percentuale giornaliera per l'intervallo 1G */
  dailyChangePercent?: number | null;
}

/**
 * Andamento del prezzo del titolo in doppia vista (Linea o Candele OHLC) con fonte
 * Scalable nativa quando disponibile, fallback Yahoo Finance, prezzo medio e acquisti segnati.
 */
export const AssetPriceChart: React.FC<AssetPriceChartProps> = ({
  priceKey,
  isin = null,
  scalableConnected = false,
  currentPrice,
  currencySymbol,
  averagePrice,
  purchaseDates,
  dailyChangePercent = null,
}) => {
  const { colors } = useAppTheme();
  const styles = getStyles(colors);
  const [mode, setMode] = useState<ChartMode>('line');
  const [range, setRange] = useState<Range>('1M');
  const [quoteSource, setQuoteSource] = useState<ScalableQuoteSource>('CONSOLIDATED');
  const [width, setWidth] = useState(0);
  const [selectedCandleIndex, setSelectedCandleIndex] = useState<number | null>(null);

  const resolvedIsin = useMemo(() => {
    if (isin && ISIN_REGEX.test(isin.toUpperCase())) return isin.toUpperCase();
    const pk = priceKey.trim().toUpperCase();
    return ISIN_REGEX.test(pk) ? pk : undefined;
  }, [isin, priceKey]);

  const firstPurchaseDate = useMemo(
    () => (purchaseDates.length > 0 ? [...purchaseDates].sort()[0] : null),
    [purchaseDates]
  );
  const selected = RANGES.find(r => r.key === range)!;

  // ---- Serie lineare ----
  const [data, setData] = useState<{ id: string; series: WeeklySeries | null; error: boolean } | null>(null);
  const maxMode = firstPurchaseDate
    ? (firstPurchaseDate >= monthsAgoKey(12) ? 'd' : firstPurchaseDate >= monthsAgoKey(60) ? 'w5' : `w:${firstPurchaseDate}`)
    : 'w5';
  const fetchMode = range === 'MAX' ? maxMode : 'd';
  const requestId = `${priceKey}|${fetchMode}`;

  useEffect(() => {
    if (mode !== 'line' || !priceKey) return;
    let cancelled = false;
    const req = fetchMode === 'd'
      ? fetchDailyYear([priceKey])
      : fetchMode === 'w5'
        ? fetchWeeklyFiveYears([priceKey])
        : fetchCloses([priceKey], shiftDateKey(firstPurchaseDate!, -7), '1wk');
    req
      .then(res => { if (!cancelled) setData({ id: requestId, series: res[priceKey] ?? null, error: false }); })
      .catch(err => {
        console.warn('Storico prezzi non disponibile:', err);
        if (!cancelled) setData({ id: requestId, series: null, error: true });
      });
    return () => { cancelled = true; };
  }, [mode, priceKey, requestId, fetchMode, firstPurchaseDate]);

  // ---- Serie candele OHLC ----
  const [candleState, setCandleState] = useState<{
    id: string;
    result: CandlesticksSeries | null;
    error: boolean;
  } | null>(null);
  const candleRequestId = `${priceKey}|${resolvedIsin || ''}|${range}|${quoteSource}`;

  useEffect(() => {
    if (mode !== 'candles' || (!priceKey && !resolvedIsin)) return;
    let cancelled = false;
    fetchCandlesticks(priceKey, resolvedIsin, range, quoteSource)
      .then(result => {
        if (!cancelled) {
          setSelectedCandleIndex(null);
          setCandleState({ id: candleRequestId, result, error: false });
        }
      })
      .catch(err => {
        console.warn('Candele OHLC non disponibili:', err);
        if (!cancelled) setCandleState({ id: candleRequestId, result: null, error: true });
      });
    return () => { cancelled = true; };
  }, [mode, priceKey, resolvedIsin, range, quoteSource, candleRequestId]);

  const currentLine = data?.id === requestId ? data : null;
  const currentCandles = candleState?.id === candleRequestId ? candleState : null;

  const linePoints = useMemo(() => {
    const today = dateKey(new Date());
    if (range === '1G' && currentPrice && currentPrice > 0 && dailyChangePercent !== null && dailyChangePercent !== undefined && dailyChangePercent !== 0) {
      const prevClose = currentPrice / (1 + dailyChangePercent / 100);
      return [
        { date: daysAgoKey(1), price: prevClose },
        { date: today, price: currentPrice },
      ];
    }
    const raw = currentLine?.series?.points ?? [];
    if (raw.length === 0) return [];
    const isScalableSeries = currentLine?.series?.source === 'scalable';
    const latest = raw[raw.length - 1].close;
    const scale = !isScalableSeries && currentPrice && latest > 0 ? currentPrice / latest : 1;
    if (range === '1G') {
      const lastTwo = raw.slice(-2).map(p => ({ date: p.date, price: p.close * scale }));
      if (currentPrice && lastTwo.length > 0 && lastTwo[lastTwo.length - 1].date < today) {
        return [...lastTwo.slice(-1), { date: today, price: currentPrice }];
      }
      return lastTwo;
    }
    const from = range === '1S'
      ? daysAgoKey(7)
      : range === '1M'
        ? monthsAgoKey(1)
        : range === 'YTD'
          ? ytdStartKey()
          : range === '1A'
            ? monthsAgoKey(12)
            : (firstPurchaseDate ?? monthsAgoKey(60));
    const list = raw.filter(p => p.date >= from).map(p => ({ date: p.date, price: p.close * scale }));
    if (currentPrice && list.length > 0 && list[list.length - 1].date < today) list.push({ date: today, price: currentPrice });
    return list;
  }, [currentLine, currentPrice, range, firstPurchaseDate, dailyChangePercent]);

  const visibleCandles = useMemo(() => {
    const raw = currentCandles?.result?.candles ?? [];
    if (raw.length === 0) return [];
    const maxBars = width > 0 ? Math.max(24, Math.min(54, Math.floor(width / 7))) : 44;
    const scaled = scaleCandles(raw, currentPrice, currentCandles?.result?.source ?? null);
    return bucketCandles(scaled, maxBars);
  }, [currentCandles, currentPrice, width]);

  const lineFirst = linePoints[0];
  const lineLast = linePoints[linePoints.length - 1];
  const candleFirst = visibleCandles[0];
  const candleLast = visibleCandles[visibleCandles.length - 1];

  const changePercent = mode === 'candles'
    ? (candleFirst && candleLast && candleFirst.open > 0 ? (candleLast.close / candleFirst.open - 1) * 100 : null)
    : (lineFirst && lineLast && lineFirst.price > 0 ? (lineLast.price / lineFirst.price - 1) * 100 : null);
  const tone = (changePercent ?? 0) >= 0 ? colors.positive : colors.negative;

  const lineChart = useMemo(() => {
    if (mode !== 'line' || linePoints.length < 2 || width === 0) return null;
    const values = linePoints.map(p => p.price);
    const showAverage = averagePrice !== null && averagePrice > 0;
    let min = Math.min(...values, ...(showAverage ? [averagePrice!] : []));
    let max = Math.max(...values, ...(showAverage ? [averagePrice!] : []));
    if (max - min < max * 0.01) {
      const mid = (max + min) / 2;
      min = mid * 0.995;
      max = mid * 1.005;
    }
    const toY = (v: number) => PAD + (1 - (v - min) / (max - min)) * (LINE_HEIGHT - PAD * 2);
    const toX = (i: number) => (i / (linePoints.length - 1)) * width;
    const path = linePoints.map((p, i) => `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toY(p.price).toFixed(1)}`).join(' ');
    const markers = Array.from(new Set(purchaseDates
      .filter(d => d >= linePoints[0].date)
      .map(d => linePoints.findIndex(p => p.date >= d))
      .filter(i => i >= 0)))
      .map(i => ({ x: toX(i), y: toY(linePoints[i].price) }));
    return { path, markers, averageY: showAverage ? toY(averagePrice!) : null };
  }, [mode, linePoints, width, averagePrice, purchaseDates]);

  const candleChart = useMemo(() => {
    if (mode !== 'candles' || visibleCandles.length === 0 || width === 0) return null;
    const showAverage = averagePrice !== null && averagePrice > 0;
    let min = Math.min(...visibleCandles.map(c => c.low), ...(showAverage ? [averagePrice!] : []));
    let max = Math.max(...visibleCandles.map(c => c.high), ...(showAverage ? [averagePrice!] : []));
    if (max - min < max * 0.008) {
      const mid = (max + min) / 2;
      min = mid * 0.996;
      max = mid * 1.004;
    }
    const toY = (v: number) => PAD + (1 - (v - min) / (max - min)) * (CANDLE_HEIGHT - PAD * 2);
    const slotW = width / visibleCandles.length;
    const bodyW = Math.max(2.5, Math.min(10, slotW * 0.64));
    const bars = visibleCandles.map((c, idx) => {
      const cx = (idx + 0.5) * slotW;
      const yHigh = toY(c.high);
      const yLow = toY(c.low);
      const yOpen = toY(c.open);
      const yClose = toY(c.close);
      const isUp = c.close >= c.open;
      const bodyTop = Math.min(yOpen, yClose);
      const bodyHeight = Math.max(1.5, Math.abs(yClose - yOpen));
      return {
        idx,
        cx,
        yHigh,
        yLow,
        bodyTop,
        bodyHeight,
        bodyW,
        color: isUp ? colors.positive : colors.negative,
      };
    });
    return { bars, averageY: showAverage ? toY(averagePrice!) : null };
  }, [mode, visibleCandles, width, averagePrice, colors.positive, colors.negative]);

  const inspectedCandle = useMemo(() => {
    if (mode !== 'candles' || visibleCandles.length === 0) return null;
    const idx = selectedCandleIndex !== null && selectedCandleIndex < visibleCandles.length
      ? selectedCandleIndex
      : visibleCandles.length - 1;
    return { bar: visibleCandles[idx], isCustom: selectedCandleIndex !== null };
  }, [mode, visibleCandles, selectedCandleIndex]);

  const onLayout = (e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width);
  const chartHeight = mode === 'candles' ? CANDLE_HEIGHT : LINE_HEIGHT;
  const isLoading = mode === 'candles' ? !currentCandles : (range !== '1G' && !currentLine);
  const hasChart = mode === 'candles' ? Boolean(candleChart) : Boolean(lineChart);

  const sourceLabel = useMemo(() => {
    if (mode === 'candles') {
      if (currentCandles?.result?.source === 'scalable') {
        const venueLabel = QUOTE_SOURCES.find(q => q.key === currentCandles.result?.quoteSource)?.label || 'Consolidato';
        return `candele Scalable (${venueLabel})`;
      }
      return 'candele Yahoo Finance';
    }
    if (range === '1G' && dailyChangePercent !== null && dailyChangePercent !== 0) {
      return scalableConnected && resolvedIsin ? 'variazione odierna Scalable' : 'variazione odierna';
    }
    return currentLine?.series?.source === 'scalable' ? 'storico Scalable' : 'chiusure Yahoo Finance';
  }, [mode, currentCandles, currentLine, range, dailyChangePercent, scalableConnected, resolvedIsin]);

  return (
    <View style={styles.container}>
      <View style={styles.headerRow}>
        <Text style={styles.title} accessibilityRole="header">Andamento del prezzo</Text>
        <View style={styles.modeSwitch} accessibilityRole="tablist" aria-label="Tipo di grafico">
          <TouchableOpacity
            onPress={() => setMode('line')}
            style={[styles.modeButton, mode === 'line' && styles.modeButtonActive]}
            accessibilityRole="tab"
            aria-selected={mode === 'line'}
          >
            <Text style={[styles.modeText, mode === 'line' && styles.modeTextActive]}>Linea</Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => setMode('candles')}
            style={[styles.modeButton, mode === 'candles' && styles.modeButtonActive]}
            accessibilityRole="tab"
            aria-selected={mode === 'candles'}
          >
            <Text style={[styles.modeText, mode === 'candles' && styles.modeTextActive]}>Candele</Text>
          </TouchableOpacity>
        </View>
      </View>

      {mode === 'candles' && scalableConnected && resolvedIsin && (
        <View style={styles.venueRow} accessibilityRole="tablist" aria-label="Borsa candele Scalable">
          {QUOTE_SOURCES.map(qs => {
            const active = quoteSource === qs.key;
            return (
              <TouchableOpacity
                key={qs.key}
                onPress={() => setQuoteSource(qs.key)}
                style={[styles.venueChip, active && styles.venueChipActive]}
                accessibilityRole="tab"
                aria-selected={active}
              >
                <Text style={[styles.venueText, active && styles.venueTextActive]}>{qs.label}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
      )}

      <View style={[styles.chart, { height: chartHeight }]} onLayout={onLayout}>
        {isLoading ? (
          <ActivityIndicator color={colors.textSecondary} />
        ) : mode === 'candles' && candleChart ? (
          <View style={{ position: 'relative', width, height: CANDLE_HEIGHT }}>
            <View aria-hidden importantForAccessibility="no-hide-descendants">
              <Svg width={width} height={CANDLE_HEIGHT}>
                {candleChart.averageY !== null && (
                  <Line
                    x1={0}
                    y1={candleChart.averageY}
                    x2={width}
                    y2={candleChart.averageY}
                    stroke={colors.textSecondary}
                    strokeWidth={1}
                    strokeDasharray="4 4"
                  />
                )}
                {candleChart.bars.map(b => {
                  const isFocused = selectedCandleIndex === b.idx;
                  return (
                    <React.Fragment key={b.idx}>
                      {isFocused && (
                        <Line
                          x1={b.cx}
                          y1={0}
                          x2={b.cx}
                          y2={CANDLE_HEIGHT}
                          stroke={withAlpha(colors.text, 0.25)}
                          strokeWidth={1}
                        />
                      )}
                      <Line
                        x1={b.cx}
                        y1={b.yHigh}
                        x2={b.cx}
                        y2={b.yLow}
                        stroke={b.color}
                        strokeWidth={isFocused ? 1.8 : 1.2}
                      />
                      <Rect
                        x={b.cx - b.bodyW / 2}
                        y={b.bodyTop}
                        width={b.bodyW}
                        height={b.bodyHeight}
                        rx={1}
                        fill={b.color}
                        stroke={isFocused ? colors.text : undefined}
                        strokeWidth={isFocused ? 1 : 0}
                      />
                    </React.Fragment>
                  );
                })}
              </Svg>
            </View>
            <View style={styles.touchGrid} pointerEvents="box-none">
              {candleChart.bars.map(b => (
                <Pressable
                  key={b.idx}
                  style={styles.touchSlot}
                  onPress={() => setSelectedCandleIndex(prev => (prev === b.idx ? null : b.idx))}
                  accessibilityLabel={`Candela ${formatCandleTime(visibleCandles[b.idx].time, range)}`}
                />
              ))}
            </View>
          </View>
        ) : lineChart ? (
          <View aria-hidden importantForAccessibility="no-hide-descendants">
            <Svg width={width} height={LINE_HEIGHT}>
              {lineChart.averageY !== null && (
                <Line x1={0} y1={lineChart.averageY} x2={width} y2={lineChart.averageY} stroke={colors.textSecondary} strokeWidth={1} strokeDasharray="4 4" />
              )}
              <Path d={lineChart.path} stroke={tone} strokeWidth={2} fill="none" strokeLinejoin="round" strokeLinecap="round" />
              {lineChart.markers.map((m, i) => (
                <Circle key={i} cx={m.x} cy={m.y} r={3.5} fill={colors.background} stroke={colors.text} strokeWidth={1.5} />
              ))}
            </Svg>
          </View>
        ) : (
          <Text style={styles.empty}>
            {(mode === 'candles' ? currentCandles?.error : currentLine?.error)
              ? 'Grafico non disponibile: prezzi storici non raggiungibili.'
              : 'Nessuno storico prezzi per questo titolo.'}
          </Text>
        )}
      </View>

      {mode === 'candles' && inspectedCandle && (
        <Text style={styles.ohlcReadout}>
          {formatCandleTime(inspectedCandle.bar.time, range)}
          {` · Ap ${currencySymbol}${formatNumber(inspectedCandle.bar.open)}`}
          {` · Max ${currencySymbol}${formatNumber(inspectedCandle.bar.high)}`}
          {` · Min ${currencySymbol}${formatNumber(inspectedCandle.bar.low)}`}
          {` · Ch ${currencySymbol}${formatNumber(inspectedCandle.bar.close)}`}
        </Text>
      )}

      {hasChart && changePercent !== null && (
        <Text style={styles.caption}>
          <Text style={{ color: tone, fontWeight: '700' }}>{changePercent >= 0 ? '+' : ''}{formatNumber(changePercent)}%</Text>
          {range === 'MAX' && firstPurchaseDate
            ? ` dall'inizio (${formatDate(firstPurchaseDate)})`
            : ` ${selected.spoken}`}
          {((mode === 'candles' ? candleChart?.averageY : lineChart?.averageY) ?? null) !== null
            ? ` · tratteggio: il tuo prezzo medio ${currencySymbol}${formatNumber(averagePrice!)}`
            : ''}
          {mode === 'line' && lineChart && lineChart.markers.length > 0 ? ' · cerchi: i tuoi acquisti' : ''}
          {mode === 'candles' ? ' · tocca una candela per OHLC' : ''}
          {` · ${sourceLabel}`}
        </Text>
      )}

      <View style={styles.rangeRow} accessibilityRole="tablist" aria-label="Periodo del grafico">
        {RANGES.map(r => {
          const isSelected = range === r.key;
          return (
            <TouchableOpacity
              key={r.key}
              onPress={() => setRange(r.key)}
              style={styles.rangeButton}
              accessibilityRole="tab"
              aria-selected={isSelected}
            >
              <View style={[styles.rangePill, isSelected && { backgroundColor: colors.text }]}>
                <Text style={[styles.rangeText, isSelected && { color: colors.background }]}>{r.key}</Text>
              </View>
            </TouchableOpacity>
          );
        })}
      </View>
    </View>
  );
};

const getStyles = (colors: ThemeColors) => StyleSheet.create({
  container: {
    marginHorizontal: 20,
    marginBottom: 24,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 10,
  },
  title: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.text,
  },
  modeSwitch: {
    flexDirection: 'row',
    backgroundColor: colors.card,
    borderRadius: 22,
    padding: 2,
    borderWidth: 1,
    borderColor: colors.border,
  },
  modeButton: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 14,
    borderRadius: 20,
  },
  modeButtonActive: {
    backgroundColor: colors.text,
  },
  modeText: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  modeTextActive: {
    color: colors.background,
  },
  venueRow: {
    flexDirection: 'row',
    gap: 6,
    marginBottom: 8,
  },
  venueChip: {
    minHeight: 44,
    minWidth: 44,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 12,
    borderRadius: 22,
    borderWidth: 1,
    borderColor: colors.border,
  },
  venueChipActive: {
    borderColor: colors.scalable,
    backgroundColor: withAlpha(colors.scalable, 0.14),
  },
  venueText: {
    fontSize: 11,
    fontWeight: '500',
    color: colors.textSecondary,
  },
  venueTextActive: {
    color: colors.scalable,
    fontWeight: '700',
  },
  rangeRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 4,
    marginTop: 12,
  },
  rangeButton: {
    minHeight: 44,
    minWidth: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rangePill: {
    minHeight: 28,
    minWidth: 44,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
    borderRadius: 14,
  },
  rangeText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.textSecondary,
  },
  chart: {
    justifyContent: 'center',
  },
  touchGrid: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    flexDirection: 'row',
  },
  touchSlot: {
    flex: 1,
    height: '100%',
  },
  empty: {
    fontSize: 13,
    lineHeight: 18,
    color: colors.textSecondary,
  },
  ohlcReadout: {
    fontSize: 11,
    lineHeight: 16,
    color: colors.text,
    marginTop: 6,
    fontVariant: ['tabular-nums'],
  },
  caption: {
    fontSize: 12,
    lineHeight: 17,
    color: colors.textSecondary,
    marginTop: 6,
    fontVariant: ['tabular-nums'],
  },
});
