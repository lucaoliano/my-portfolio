import React, { useMemo, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, LayoutChangeEvent } from 'react-native';
import Svg, { Path, Line } from 'react-native-svg';
import { useAppTheme } from '../theme/ThemeContext';
import { ThemeColors } from '../theme/colors';
import { formatDate, formatNumber, formatSignedCurrency, whenWithPreposition } from '../utils/formatters';
import { periodStart } from '../utils/periodPerformance';
import { HistoryPoint } from '../hooks/usePortfolioHistory';

export type TimeframeKey = '1G' | '1S' | '1M' | 'YTD' | '1A' | 'MAX';

const RANGES: { key: TimeframeKey; label: string; spoken: string }[] = [
  { key: '1G', label: 'oggi', spoken: 'Oggi' },
  { key: '1S', label: '7 giorni fa', spoken: 'Ultima settimana' },
  { key: '1M', label: 'un mese fa', spoken: 'Ultimo mese' },
  { key: 'YTD', label: 'inizio anno', spoken: 'Da inizio anno' },
  { key: '1A', label: 'un anno fa', spoken: 'Ultimo anno' },
  { key: 'MAX', label: "l'inizio dello storico", spoken: "Dall'inizio dell'investimento" },
];

const CHART_HEIGHT = 64;
const PAD = 4;

export interface LiveHistoryPoint {
  invested: number;
  costBasis: number;
}

interface PortfolioTrendChartProps {
  points: HistoryPoint[];
  /** Valori di adesso: l'ultimo punto è quello live, non la fotografia salvata */
  live: LiveHistoryPoint | null;
  range: TimeframeKey;
  onChangeRange: (range: TimeframeKey) => void;
  /** Guadagno già incassato con le vendite fino a un punto dello storico */
  realizedAt?: (point: HistoryPoint) => number;
  /** Lo stesso, fino ad adesso */
  realizedNow?: number;
  /** Variazione giornaliera in euro per la vista 1G */
  dailyChange?: number | null;
  hasDailyData?: boolean;
  dailyLabel?: string;
}

const dateKey = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const daysAgoKey = (days: number) => {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return dateKey(d);
};

/** Giorni di scarto ammessi tra l'inizio del periodo e il punto di partenza (weekend, festivi) */
const MAX_START_GAP_DAYS = 7;

const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400000);

/**
 * Andamento del guadagno (valore meno costo, più quanto incassato con le vendite): i versamenti del PAC non sembrano rendimento,
 * quindi verde e rosso tornano a voler dire guadagno e perdita, come nel resto dell'app.
 */
export const PortfolioTrendChart: React.FC<PortfolioTrendChartProps> = ({
  points,
  live,
  range,
  onChangeRange,
  realizedAt,
  realizedNow = 0,
  dailyChange = null,
  hasDailyData = false,
  dailyLabel = 'Oggi',
}) => {
  const { colors } = useAppTheme();
  const styles = getStyles(colors);
  const [width, setWidth] = useState(0);

  // Il punto di oggi viene dai numeri live
  const allPoints = useMemo(() => {
    const today = dateKey(new Date());
    const past = points.filter(p => p.date !== today);
    const stored = points.find(p => p.date === today);
    const gainOf = (p: HistoryPoint) => p.invested - p.costBasis + (realizedAt?.(p) ?? 0);
    const todayPoint = live
      ? { date: today, gain: live.invested - live.costBasis + realizedNow, costBasis: live.costBasis, complete: true, backfilled: false }
      : stored
        ? { date: today, gain: gainOf(stored), costBasis: stored.costBasis, complete: stored.complete, backfilled: false }
        : null;
    const mapped = past.map(p => ({ date: p.date, gain: gainOf(p), costBasis: p.costBasis, complete: p.complete, backfilled: !!p.backfilled }));
    return todayPoint ? [...mapped, todayPoint] : mapped;
  }, [points, live, realizedAt, realizedNow]);

  const series = useMemo(() => {
    if (range === '1G') {
      if (live && hasDailyData && dailyChange !== null) {
        const todayGain = live.invested - live.costBasis + realizedNow;
        return [
          { date: daysAgoKey(1), gain: todayGain - dailyChange, costBasis: live.costBasis, complete: true, backfilled: false },
          { date: dateKey(new Date()), gain: todayGain, costBasis: live.costBasis, complete: true, backfilled: false },
        ];
      }
      return allPoints.length >= 2 ? allPoints.slice(-2) : [];
    }
    if (range === 'MAX') return allPoints;
    // Stesso inizio della riga del rendimento: si parte dall'ultima chiusura fino a quel giorno,
    // altrimenti di weekend o festivo si perderebbe il primo movimento del periodo
    const from = periodStart(range);
    const inRange = allPoints.filter(p => p.date > from);
    const base = allPoints.filter(p => p.date <= from).pop();
    return base && daysBetween(base.date, from) <= MAX_START_GAP_DAYS ? [base, ...inRange] : inRange;
  }, [allPoints, range, live, realizedNow, hasDailyData, dailyChange]);

  const onLayout = (e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width);

  const first = series[0];
  const last = series[series.length - 1];
  const delta = first && last ? last.gain - first.gain : 0;
  const tone = delta >= 0 ? colors.positive : colors.negative;
  // Storico più corto del periodo scelto: si dice da quale giorno parte davvero il confronto
  const startsLate = range !== '1G' && range !== 'MAX' && !!first
    && daysBetween(periodStart(range), first.date) > MAX_START_GAP_DAYS;
  const rangeLabel = startsLate ? whenWithPreposition('a', formatDate(first.date)) : `a ${RANGES.find(r => r.key === range)!.label}`;
  const hasIncomplete = series.some(p => !p.complete);
  const hasBackfill = series.some(p => p.backfilled);

  const chart = useMemo(() => {
    if (series.length < 2 || width === 0) return null;
    const values = series.map(p => p.gain);
    let min = Math.min(...values);
    let max = Math.max(...values);
    // Scala minima pari al 2% del capitale versato: un movimento di pochi euro non deve sembrare un crollo
    const minSpan = Math.max(1, Math.abs(series[series.length - 1].costBasis) * 0.02);
    if (max - min < minSpan) {
      const mid = (max + min) / 2;
      min = mid - minSpan / 2;
      max = mid + minSpan / 2;
    }
    const span = max - min;
    const toY = (v: number) => PAD + (1 - (v - min) / span) * (CHART_HEIGHT - PAD * 2);
    // Distanza in giorni, non per numero di punti: lo storico oltre un anno ha un punto a settimana
    const start = series[0].date;
    const totalDays = Math.max(1, daysBetween(start, series[series.length - 1].date));
    const path = series
      .map((p, i) => {
        const x = (daysBetween(start, p.date) / totalDays) * width;
        return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${toY(p.gain).toFixed(1)}`;
      })
      .join(' ');
    // Linea del pareggio solo se il periodo la attraversa: sopra si guadagna, sotto si perde
    const zeroY = min < 0 && max > 0 ? toY(0) : null;
    return { path, zeroY };
  }, [series, width]);

  return (
    <View style={styles.container}>
      <View style={styles.chart} onLayout={onLayout}>
        {chart ? (
          // Decorativo per gli screen reader (anche sul web): il dato è nella didascalia
          <View aria-hidden importantForAccessibility="no-hide-descendants">
            <Svg width={width} height={CHART_HEIGHT}>
              {chart.zeroY !== null && (
                <Line x1={0} y1={chart.zeroY} x2={width} y2={chart.zeroY} stroke={colors.border} strokeWidth={1} strokeDasharray="4 4" />
              )}
              <Line x1={0} y1={CHART_HEIGHT - 1} x2={width} y2={CHART_HEIGHT - 1} stroke={colors.border} strokeWidth={1} />
              <Path d={chart.path} stroke={tone} strokeWidth={2} fill="none" strokeLinejoin="round" strokeLinecap="round" />
            </Svg>
          </View>
        ) : (
          <Text style={styles.empty}>
            {range === '1G'
              ? 'Variazione giornaliera non ancora disponibile per questo portafoglio.'
              : allPoints.length === 0
                ? "L'andamento del guadagno si costruisce da oggi: ogni giorno in cui apri l'app aggiunge un punto."
                : 'Serve almeno un altro giorno di storico per disegnare il grafico.'}
          </Text>
        )}
      </View>

      {chart && (
        <Text
          style={styles.caption}
          accessibilityLabel={
            range === '1G'
              ? `${dailyLabel}: ${formatSignedCurrency(delta)}`
              : `Guadagno ${delta >= 0 ? 'aumentato' : 'diminuito'} di ${formatNumber(Math.abs(delta))} euro ${range === 'MAX' ? `dall'inizio (${formatDate(first.date)})` : `rispetto ${rangeLabel}`}, versamenti esclusi`
          }
        >
          <Text style={{ color: tone, fontWeight: '700' }}>{formatSignedCurrency(delta)}</Text>
          {range === '1G'
            ? ` · ${dailyLabel.toLowerCase()}`
            : range === 'MAX' && Math.abs(first.gain) >= 1
              // Lo storico non parte dal primo acquisto: il guadagno di quel giorno spiega la differenza col totale
              ? ` dal ${formatDate(first.date)}, primo giorno dello storico, quando il guadagno era già di ${formatSignedCurrency(first.gain)}`
              : range === 'MAX'
                ? ` di guadagno dall'inizio (${formatDate(first.date)})`
                : ` di guadagno rispetto ${rangeLabel}`}
          {range !== '1G' ? ' · versamenti esclusi' : ''}
          {range !== '1G' && hasBackfill ? ' · giorni passati ricostruiti dai prezzi di chiusura' : ''}
          {range !== '1G' && hasIncomplete ? ' · alcuni giorni con dati incompleti' : ''}
        </Text>
      )}

      <View style={styles.rangeRow} accessibilityRole="tablist" aria-label="Intervallo grafico e rendimenti">
        {RANGES.map(r => {
          const selected = range === r.key;
          return (
            <TouchableOpacity
              key={r.key}
              onPress={() => onChangeRange(r.key)}
              style={styles.rangeButton}
              accessibilityRole="tab"
              aria-selected={selected}
              accessibilityLabel={r.key}
            >
              <View style={[styles.rangePill, selected && { backgroundColor: colors.text }]}>
                <Text style={[styles.rangeText, selected && { color: colors.background }]}>{r.key}</Text>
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
    marginTop: 14,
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
    height: CHART_HEIGHT,
    justifyContent: 'center',
  },
  empty: {
    fontSize: 12,
    lineHeight: 17,
    color: colors.textSecondary,
  },
  caption: {
    fontSize: 12,
    lineHeight: 17,
    color: colors.textSecondary,
    marginTop: 6,
    fontVariant: ['tabular-nums'],
  },
});
