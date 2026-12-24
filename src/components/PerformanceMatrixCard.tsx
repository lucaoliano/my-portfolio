import React, { useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { CalendarRange } from 'lucide-react-native';
import { useAppTheme } from '../theme/ThemeContext';
import { ThemeColors, withAlpha } from '../theme/colors';
import { fetchScalablePerformanceMatrix } from '../services/scalableMcp';
import { ScalablePerformanceMatrix } from '../types';
import { formatNumber } from '../utils/formatters';
import { PerformanceGranularity, isPeriodInProgress, performanceLabel } from '../utils/scalableInsights';

const TABS: { key: PerformanceGranularity; label: string; limit: number }[] = [
  { key: 'yearly', label: 'Anni', limit: 10 },
  { key: 'quarterly', label: 'Trimestri', limit: 8 },
  { key: 'monthly', label: 'Mesi', limit: 12 },
];

/** Rendimenti del titolo per anno, trimestre e mese, richiesti a Scalable solo quando servono. */
export const PerformanceMatrixCard = ({ isin }: { isin: string }) => {
  const { colors } = useAppTheme();
  const styles = getStyles(colors);
  const [matrix, setMatrix] = useState<ScalablePerformanceMatrix | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'done' | 'error'>('idle');
  const [tab, setTab] = useState<PerformanceGranularity>('yearly');

  const load = async () => {
    setState('loading');
    try {
      setMatrix(await fetchScalablePerformanceMatrix(isin));
      setState('done');
    } catch {
      setState('error');
    }
  };

  const entries = matrix ? matrix[tab].slice(0, TABS.find(t => t.key === tab)!.limit) : [];

  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <View style={styles.titleRow}>
          <CalendarRange size={15} color={colors.scalable} />
          <Text style={styles.title}>Rendimenti per periodo</Text>
        </View>
        {(state === 'idle' || state === 'loading' || state === 'error') && (
          <TouchableOpacity
            style={styles.loadButton}
            onPress={load}
            disabled={state === 'loading'}
            accessibilityRole="button"
            accessibilityLabel={state === 'error' ? 'Riprova a caricare i rendimenti' : 'Carica i rendimenti per periodo'}
          >
            {state === 'loading'
              ? <ActivityIndicator size="small" color={colors.textSecondary} />
              : <Text style={styles.loadText}>{state === 'error' ? 'Riprova' : 'Carica'}</Text>}
          </TouchableOpacity>
        )}
      </View>

      {state === 'error' && <Text style={styles.note}>Scalable non ha risposto. Riprova tra poco.</Text>}
      {state === 'done' && !matrix && <Text style={styles.note}>Scalable non ha rendimenti storici per questo titolo.</Text>}

      {matrix && (
        <>
          <View style={styles.tabs} accessibilityRole="radiogroup" aria-label="Periodo dei rendimenti">
            {TABS.map(t => (
              <TouchableOpacity
                key={t.key}
                style={[styles.tab, tab === t.key && styles.tabActive]}
                onPress={() => setTab(t.key)}
                accessibilityRole="radio"
                aria-checked={tab === t.key}
              >
                <Text style={[styles.tabText, tab === t.key && styles.tabTextActive]}>{t.label}</Text>
              </TouchableOpacity>
            ))}
          </View>
          {entries.length === 0 && <Text style={styles.note}>Nessun dato per questo periodo.</Text>}
          {entries.map(entry => (
            <View key={`${entry.year}-${entry.period ?? 0}`} style={styles.row}>
              <Text style={styles.label}>
                {performanceLabel(entry, tab)}
                {isPeriodInProgress(entry, tab) && <Text style={styles.inProgress}> · in corso</Text>}
              </Text>
              <Text style={[styles.value, { color: entry.percent >= 0 ? colors.positive : colors.negative }]}>
                {entry.percent >= 0 ? '+' : ''}{formatNumber(entry.percent)}%
              </Text>
            </View>
          ))}
          <Text style={styles.note}>Andamento del titolo, non della tua posizione.</Text>
        </>
      )}
    </View>
  );
};

const getStyles = (colors: ThemeColors) => StyleSheet.create({
  card: {
    backgroundColor: colors.card,
    borderRadius: 12,
    padding: 12,
    marginHorizontal: 20,
    marginTop: 16,
    marginBottom: 16,
    borderWidth: 1,
    borderColor: colors.border,
  },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  title: { fontSize: 12, fontWeight: '700', color: colors.scalable },
  loadButton: { minHeight: 44, minWidth: 44, alignItems: 'flex-end', justifyContent: 'center' },
  loadText: { color: colors.scalable, fontSize: 13, fontWeight: '600' },
  tabs: { flexDirection: 'row', gap: 8, marginTop: 10, marginBottom: 4 },
  tab: {
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: 22,
    borderWidth: 1,
    borderColor: colors.inputBorder,
    justifyContent: 'center',
  },
  tabActive: { borderColor: colors.text, backgroundColor: withAlpha(colors.text, 0.1) },
  tabText: { fontSize: 14, fontWeight: '500', color: colors.textSecondary },
  tabTextActive: { color: colors.text, fontWeight: '600' },
  row: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: colors.border },
  label: { fontSize: 14, color: colors.text },
  inProgress: { fontSize: 12, color: colors.textSecondary },
  value: { fontSize: 14, fontWeight: '600', fontVariant: ['tabular-nums'] },
  note: { fontSize: 12, lineHeight: 16, color: colors.textSecondary, marginTop: 8 },
});
