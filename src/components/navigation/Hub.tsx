import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ChevronRight } from '../icons';
import { useAppTheme } from '../../theme/ThemeContext';
import { ThemeColors } from '../../theme/colors';
import { spacing } from '../../theme/spacing';
import { radii, continuousCurve } from '../../theme/radius';
import { contentColumn } from '../../theme/layout';

/** Pagina di una destinazione: un titolo e un elenco di righe. */
export const HubScreen = ({ title, children }: { title: string; children: React.ReactNode }) => {
  const { colors } = useAppTheme();
  const styles = getStyles(colors);
  return (
    <SafeAreaView style={styles.container} edges={['top', 'left', 'right']}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title} accessibilityRole="header">{title}</Text>
        {children}
      </ScrollView>
    </SafeAreaView>
  );
};

export const HubGroup = ({ children }: { children: React.ReactNode }) => {
  const { colors } = useAppTheme();
  return <View style={getStyles(colors).group}>{children}</View>;
};

interface HubRowProps {
  label: string;
  Icon: typeof ChevronRight;
  detail?: string;
  value?: string;
  onPress: () => void;
  accessibilityLabel?: string;
  destructive?: boolean;
  /** false per le azioni che non aprono un'altra pagina */
  chevron?: boolean;
}

export const HubRow = ({ label, Icon, detail, value, onPress, accessibilityLabel, destructive, chevron = true }: HubRowProps) => {
  const { colors } = useAppTheme();
  const styles = getStyles(colors);
  const tint = destructive ? colors.negative : colors.text;
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.inputBackground }]}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? [label, value, detail].filter(Boolean).join(', ')}
    >
      <Icon size={22} color={tint} />
      <View style={styles.texts}>
        <Text style={[styles.label, { color: tint }]}>{label}</Text>
        {detail ? <Text style={styles.detail}>{detail}</Text> : null}
      </View>
      {value ? <Text style={styles.value}>{value}</Text> : null}
      {chevron && <ChevronRight size={18} color={colors.textSecondary} />}
    </Pressable>
  );
};

const getStyles = (colors: ThemeColors) => StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  content: { ...contentColumn, paddingHorizontal: spacing.lg, paddingTop: spacing.xxl, paddingBottom: spacing.xxxl },
  title: { color: colors.text, fontSize: 22, fontWeight: '700', marginBottom: spacing.sm },
  group: {
    marginTop: spacing.md,
    backgroundColor: colors.card,
    borderRadius: radii.md,
    ...continuousCurve,
    borderWidth: 1,
    borderBottomWidth: 0,
    borderColor: colors.border,
    overflow: 'hidden',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: 56,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  texts: { flex: 1, minWidth: 0 },
  label: { fontSize: 16, fontWeight: '500' },
  detail: { color: colors.textSecondary, fontSize: 13, lineHeight: 18, marginTop: 2 },
  value: { color: colors.textSecondary, fontSize: 14, fontVariant: ['tabular-nums'] },
});
