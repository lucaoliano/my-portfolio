import React from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { AlertCircle, CheckCircle2, X } from '../icons';
import { useAppTheme } from '../../theme/ThemeContext';
import { ThemeColors, withAlpha } from '../../theme/colors';
import { spacing } from '../../theme/spacing';
import { radii, continuousCurve } from '../../theme/radius';
import { shadows } from '../../theme/shadows';
import type { SyncBannerState } from '../../hooks/useScalableSync';

interface Props {
  banner: SyncBannerState;
  bottom: number;
  onReconnect: () => void;
  onRetry: () => void;
  onClose: () => void;
}

/** Stato della sincronizzazione: toast in basso, così non copre il bilancio totale. */
export const SyncBanner = ({ banner, bottom, onReconnect, onRetry, onClose }: Props) => {
  const { colors } = useAppTheme();
  const styles = getStyles(colors);

  return (
    <View
      style={[styles.banner, { bottom }, styles[banner.type]]}
      accessibilityLiveRegion="polite"
      accessibilityRole={banner.type === 'error' ? 'alert' : undefined}
    >
      <TouchableOpacity
        style={styles.body}
        onPress={() => {
          if (banner.sessionExpired) onReconnect();
        }}
        disabled={!banner.sessionExpired}
        activeOpacity={0.7}
        accessibilityRole={banner.sessionExpired ? 'button' : 'text'}
        accessibilityHint={banner.sessionExpired ? 'Apre la schermata per ricollegare Scalable' : undefined}
      >
        {banner.type === 'syncing' ? (
          <ActivityIndicator size="small" color={colors.scalable} style={styles.icon} />
        ) : banner.type === 'success' ? (
          <CheckCircle2 size={18} color={colors.positive} style={styles.icon} />
        ) : (
          <AlertCircle size={18} color={banner.type === 'partial' ? colors.warning : colors.negative} style={styles.icon} />
        )}
        <Text style={styles.text}>{banner.message}</Text>
      </TouchableOpacity>

      {banner.type === 'error' && !banner.sessionExpired && (
        <TouchableOpacity style={styles.retry} onPress={onRetry} accessibilityRole="button">
          <Text style={styles.retryText}>Riprova</Text>
        </TouchableOpacity>
      )}

      {banner.type !== 'syncing' && (
        <TouchableOpacity style={styles.close} onPress={onClose} accessibilityRole="button" accessibilityLabel="Chiudi messaggio">
          <X size={16} color={colors.textSecondary} />
        </TouchableOpacity>
      )}
    </View>
  );
};

const getStyles = (colors: ThemeColors) => StyleSheet.create({
  banner: {
    position: 'absolute',
    left: spacing.lg,
    right: spacing.lg,
    maxWidth: 560,
    alignSelf: 'center',
    marginHorizontal: 'auto',
    zIndex: 10,
    boxShadow: shadows.floating,
    paddingVertical: spacing.sm,
    paddingLeft: 14,
    paddingRight: 4,
    borderRadius: radii.md,
    ...continuousCurve,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  syncing: { backgroundColor: colors.scalableSurface, borderColor: withAlpha(colors.scalable, 0.35) },
  success: { backgroundColor: colors.card, borderColor: withAlpha(colors.positive, 0.35) },
  partial: { backgroundColor: colors.card, borderColor: withAlpha(colors.warning, 0.35) },
  error: { backgroundColor: colors.negativeSurface, borderColor: withAlpha(colors.negative, 0.35) },
  body: { flexDirection: 'row', alignItems: 'center', flex: 1, minHeight: 28 },
  icon: { marginRight: 10 },
  text: { flex: 1, fontSize: 13, lineHeight: 18, fontWeight: '600', color: colors.text },
  // Bottone a contorno: il testo chiaro su rosso pieno non arrivava a 3:1 nel tema scuro
  retry: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.negative,
    marginLeft: 8,
  },
  retryText: { fontSize: 13, fontWeight: '700', color: colors.text },
  close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
});
