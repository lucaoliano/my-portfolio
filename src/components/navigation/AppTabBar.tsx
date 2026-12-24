import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { BottomTabBarProps } from 'expo-router/js-tabs';
import { BarChart3, Landmark, Menu, Wallet } from '../icons';
import { useAppTheme } from '../../theme/ThemeContext';
import { ThemeColors } from '../../theme/colors';
import { spacing } from '../../theme/spacing';
import { radii, continuousCurve } from '../../theme/radius';
import { layout } from '../../theme/layout';
import { auth } from '../../config/firebase';
import { useWideLayout } from '../../hooks/useWideLayout';

const DESTINATIONS: Record<string, { label: string; Icon: typeof Wallet }> = {
  index: { label: 'Panoramica', Icon: Wallet },
  analisi: { label: 'Analisi', Icon: BarChart3 },
  fisco: { label: 'Fisco', Icon: Landmark },
  altro: { label: 'Altro', Icon: Menu },
};

/** Le quattro destinazioni: barra in basso sul telefono, colonna a sinistra sugli schermi larghi. */
export const AppTabBar = ({ state, emitter, navigateToTab, insets }: BottomTabBarProps) => {
  const { colors } = useAppTheme();
  const isWide = useWideLayout();
  const styles = getStyles(colors);
  // Al primo disegno, prima del rinvio al login, chi non è entrato non deve vedere la barra
  if (!auth.currentUser) return null;

  return (
    <View
      style={isWide
        ? [styles.sidebar, { width: layout.sidebarWidth + insets.left, paddingLeft: insets.left + spacing.md, paddingTop: insets.top + spacing.xxl }]
        : [styles.bar, { height: layout.tabBarHeight + insets.bottom, paddingBottom: insets.bottom, paddingLeft: insets.left, paddingRight: insets.right }]}
      role="tablist"
      aria-label="Sezioni"
      aria-orientation={isWide ? 'vertical' : 'horizontal'}
    >
      {isWide && <Text style={styles.brand}>My Portfolio</Text>}
      {state.routes.map((route, index) => {
        const destination = DESTINATIONS[route.name];
        if (!destination) return null;
        const { label, Icon } = destination;
        const selected = state.index === index;
        const color = selected ? colors.text : colors.textSecondary;
        const onPress = () => {
          const event = emitter.emit({ type: 'tabPress', target: route.key, canPreventDefault: true });
          if (!selected && !event.defaultPrevented) navigateToTab(route.key);
        };
        return (
          <Pressable
            key={route.key}
            onPress={onPress}
            style={isWide ? [styles.sideItem, selected && styles.selectedSurface] : styles.barItem}
            role="tab"
            aria-selected={selected}
            accessibilityLabel={label}
          >
            <View style={!isWide && [styles.barIcon, selected && styles.selectedSurface]}>
              <Icon size={22} color={color} />
            </View>
            <Text style={[isWide ? styles.sideLabel : styles.barLabel, { color }, selected && styles.selectedLabel]} numberOfLines={1}>
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
};

const getStyles = (colors: ThemeColors) => StyleSheet.create({
  bar: {
    flexDirection: 'row',
    backgroundColor: colors.card,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  barItem: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 2 },
  barIcon: { paddingHorizontal: spacing.lg, paddingVertical: 2, borderRadius: radii.round },
  barLabel: { fontSize: 12, fontWeight: '500' },
  sidebar: {
    backgroundColor: colors.card,
    borderRightWidth: 1,
    borderRightColor: colors.border,
    paddingRight: spacing.md,
    gap: spacing.xs,
  },
  brand: { color: colors.text, fontSize: 18, fontWeight: '700', paddingHorizontal: spacing.md, marginBottom: spacing.lg },
  sideItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: 48,
    paddingHorizontal: spacing.md,
    borderRadius: radii.md,
    ...continuousCurve,
  },
  sideLabel: { fontSize: 15, fontWeight: '500' },
  selectedSurface: { backgroundColor: colors.inputBackground },
  selectedLabel: { fontWeight: '700' },
});
