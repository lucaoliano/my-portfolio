import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { AlertTriangle } from './icons';
import { useAppTheme } from '../theme/ThemeContext';
import { ThemeColors } from '../theme/colors';
import { ScalablePositionMismatch } from '../types';
import { formatQuantity } from '../utils/formatters';

/** Titoli per cui i movimenti dell'app non tornano con le posizioni dichiarate da Scalable. Solo avviso. */
export const PositionMismatchCard = ({ mismatches }: { mismatches?: ScalablePositionMismatch[] }) => {
  const { colors } = useAppTheme();
  if (!mismatches?.length) return null;
  const styles = getStyles(colors);

  return (
    <View style={styles.card}>
      <View style={styles.titleRow}>
        <AlertTriangle size={15} color={colors.warning} />
        <Text style={styles.title} accessibilityRole="header">Quantità diverse da Scalable</Text>
      </View>
      {mismatches.map(m => (
        <Text key={m.isin} style={styles.row}>
          {m.name}: {formatQuantity(m.appQuantity)} nell&apos;app, {formatQuantity(m.scalableQuantity)} su Scalable
        </Text>
      ))}
      <Text style={styles.note}>
        Possono mancare dei movimenti, oppure c&apos;è stato un frazionamento o un trasferimento di titoli.
        Le quantità non vengono modificate in automatico.
      </Text>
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
    borderColor: colors.warning,
  },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  title: { fontSize: 12, fontWeight: '700', color: colors.warning },
  row: { fontSize: 14, color: colors.text, marginTop: 8, fontVariant: ['tabular-nums'] },
  note: { fontSize: 12, lineHeight: 16, color: colors.textSecondary, marginTop: 8 },
});
