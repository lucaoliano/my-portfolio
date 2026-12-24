import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { ChevronRight } from '../icons';
import { useAppTheme } from '../../theme/ThemeContext';
import { ThemeColors } from '../../theme/colors';
import { spacing } from '../../theme/spacing';
import { radii, continuousCurve } from '../../theme/radius';
import { NetWorth, netWorthExplanation } from '../../utils/netWorth';
import { formatDecimal, formatNumber } from '../../utils/formatters';

interface Props {
  netWorth: NetWorth;
  cashInBalance: boolean;
  onPress: () => void;
}

/** Patrimonio totale con la sua composizione; il dettaglio dei conti è nella pagina Scalable. */
export const NetWorthCard = ({ netWorth, cashInBalance, onPress }: Props) => {
  const { colors } = useAppTheme();
  const styles = getStyles(colors);
  const share = (percent: number | null) => (percent === null ? '' : `${formatDecimal(percent, 1)}%`);

  return (
    <Pressable
      testID="net-worth"
      style={styles.card}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`Patrimonio totale €${formatNumber(netWorth.total)}: ${netWorth.parts.map(p => `${p.label} €${formatNumber(p.value)} ${share(p.percent)}`).join(', ')}`}
    >
      <View style={styles.header}>
        <Text style={styles.title}>Patrimonio totale</Text>
        <Text style={styles.total}>€{formatNumber(netWorth.total)}</Text>
        <ChevronRight size={16} color={colors.textSecondary} />
      </View>
      {netWorth.parts.map(part => (
        <View key={part.key} style={styles.row} testID={`net-worth-${part.key}`}>
          <Text style={styles.label}>{part.label}</Text>
          <Text style={styles.value}>€{formatNumber(part.value)}</Text>
          <Text style={styles.percent}>{share(part.percent)}</Text>
        </View>
      ))}
      <Text style={styles.note}>{netWorthExplanation(netWorth, cashInBalance)}</Text>
      {netWorth.notes.map(note => (
        <Text key={note} style={styles.warning}>{note}</Text>
      ))}
    </Pressable>
  );
};

const getStyles = (colors: ThemeColors) => StyleSheet.create({
  card: {
    marginTop: spacing.lg,
    padding: 14,
    borderRadius: radii.md,
    ...continuousCurve,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
  },
  header: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginBottom: spacing.xs },
  title: { flex: 1, color: colors.text, fontSize: 15, fontWeight: '700' },
  total: { color: colors.text, fontSize: 18, fontWeight: '700', fontVariant: ['tabular-nums'] },
  row: { flexDirection: 'row', alignItems: 'center', paddingTop: 6 },
  label: { flex: 1, color: colors.textSecondary, fontSize: 13 },
  value: { color: colors.text, fontSize: 13, fontWeight: '600', fontVariant: ['tabular-nums'] },
  percent: { width: 56, textAlign: 'right', color: colors.textSecondary, fontSize: 12, fontVariant: ['tabular-nums'] },
  note: { marginTop: spacing.sm, color: colors.textSecondary, fontSize: 12, lineHeight: 17 },
  warning: { marginTop: spacing.xs, color: colors.warning, fontSize: 12, lineHeight: 17 },
});
