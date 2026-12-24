import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { AlertCircle, X } from '../icons';
import { useAppTheme } from '../../theme/ThemeContext';
import { ThemeColors, withAlpha } from '../../theme/colors';
import { spacing } from '../../theme/spacing';
import { radii, continuousCurve } from '../../theme/radius';

interface Props {
  text: string;
  onReconnect: () => void;
  /** Assente = l'avviso non si può chiudere */
  onDismiss?: () => void;
}

/** Avviso sulla sessione Scalable (scaduta o in scadenza) con il collegamento rapido. */
export const ScalableSessionNotice = ({ text, onReconnect, onDismiss }: Props) => {
  const { colors } = useAppTheme();
  const styles = getStyles(colors);

  return (
    <View testID="scalable-session-notice" style={styles.notice}>
      <AlertCircle size={16} color={colors.warning} />
      <Text style={styles.text}>{text}</Text>
      <TouchableOpacity style={styles.action} onPress={onReconnect} accessibilityRole="button">
        <Text style={styles.actionText}>Ricollega</Text>
      </TouchableOpacity>
      {onDismiss && (
        <TouchableOpacity style={styles.close} onPress={onDismiss} accessibilityRole="button" accessibilityLabel="Chiudi avviso">
          <X size={16} color={colors.textSecondary} />
        </TouchableOpacity>
      )}
    </View>
  );
};

const getStyles = (colors: ThemeColors) => StyleSheet.create({
  notice: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'stretch',
    backgroundColor: colors.warningSurface,
    borderWidth: 1,
    borderColor: withAlpha(colors.warning, 0.35),
    borderRadius: radii.md,
    ...continuousCurve,
    paddingLeft: spacing.md,
    marginBottom: spacing.md,
  },
  text: { flex: 1, fontSize: 13, lineHeight: 18, color: colors.text, marginHorizontal: spacing.sm, paddingVertical: spacing.sm },
  action: { minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.sm },
  actionText: { fontSize: 13, fontWeight: '700', color: colors.text, textDecorationLine: 'underline' },
  close: { width: 40, height: 44, alignItems: 'center', justifyContent: 'center' },
});
