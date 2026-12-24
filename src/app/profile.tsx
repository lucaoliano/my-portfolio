import React, { useState } from 'react';
import { View, StyleSheet, Pressable, Modal, ActivityIndicator } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { ChevronRight, User as UserIcon, LogOut, Calculator, Settings, Lock, Trash2 } from '../components/icons';
import { ScreenHeader } from '../components/ScreenHeader';
import { useAppTheme } from '../theme/ThemeContext';
import { ThemeColors } from '../theme/colors';
import { spacing } from '../theme/spacing';
import { radii, continuousCurve } from '../theme/radius';
import { ThemedText } from '../components/ui/ThemedText';
import { Button } from '../components/ui/Button';
import { auth, signOutAndClearData } from '../config/firebase';
import { useBiometrics } from '../hooks/useBiometrics';
import { requestAppLock } from '../utils/appLock';
import { deleteUserAccount } from '../services/scalableMcp';
import { contentColumn } from '../theme/layout';

export default function ProfileScreen() {
  const { colors } = useAppTheme();
  const styles = getStyles(colors);
  const router = useRouter();
  const userId = auth.currentUser?.uid;
  const { isEnabled: biometricLockEnabled } = useBiometrics(userId);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [confirmDeleteVisible, setConfirmDeleteVisible] = useState(false);
  const [deletingAccount, setDeletingAccount] = useState(false);

  const handleLogout = async () => {
    setLogoutError(null);
    try {
      await signOutAndClearData();
      router.replace('/login');
    } catch (error) {
      console.warn('Errore logout:', error);
      setLogoutError('Uscita non riuscita. Riprova.');
    }
  };

  const handleLockNow = () => {
    requestAppLock();
    if (router.canGoBack()) {
      router.back();
    }
  };

  const handleDeleteAccount = async () => {
    if (deletingAccount) return;
    setDeletingAccount(true);
    setLogoutError(null);
    try {
      await deleteUserAccount();
      setConfirmDeleteVisible(false);
      await signOutAndClearData();
      router.replace('/login');
    } catch (error) {
      console.warn('Errore eliminazione account:', error);
      setConfirmDeleteVisible(false);
      setLogoutError('Eliminazione non riuscita. Riprova tra qualche istante.');
    } finally {
      setDeletingAccount(false);
    }
  };

  return (
    <SafeAreaView style={styles.container} edges={['top', 'left', 'right']}>
      <ScreenHeader title="Profilo" />

      <View style={styles.content}>
        <View style={styles.avatarContainer} aria-hidden>
          <UserIcon size={56} color={colors.textSecondary} />
        </View>

        <ThemedText variant="title" style={styles.emailText}>
          {auth.currentUser?.email || 'Utente'}
        </ThemedText>

        <View style={styles.menuCard}>
          <Pressable
            style={({ pressed }) => [
              styles.menuRow,
              { backgroundColor: pressed ? colors.inputBackground : colors.card },
            ]}
            onPress={() => router.push('/pac-calculator' as never)}
            accessibilityRole="button"
          >
            <View style={styles.menuLeft}>
              <Calculator size={20} color={colors.textSecondary} style={{ marginRight: spacing.md }} />
              <ThemedText variant="bodyMedium">Simulatore PAC</ThemedText>
            </View>
            <ChevronRight size={20} color={colors.textSecondary} />
          </Pressable>

          <Pressable
            style={({ pressed }) => [
              styles.menuRow,
              { borderBottomWidth: 0, backgroundColor: pressed ? colors.inputBackground : colors.card },
            ]}
            onPress={() => router.push('/settings' as never)}
            accessibilityRole="button"
          >
            <View style={styles.menuLeft}>
              <Settings size={20} color={colors.textSecondary} style={{ marginRight: spacing.md }} />
              <ThemedText variant="bodyMedium">Impostazioni</ThemedText>
            </View>
            <ChevronRight size={20} color={colors.textSecondary} />
          </Pressable>
        </View>

        <View style={[styles.buttonWrapper, { gap: spacing.md }]}>
          {biometricLockEnabled && (
            <Button
              variant="secondary"
              size="lg"
              fullWidth
              title="Blocca app ora"
              icon={<Lock size={20} color={colors.text} />}
              onPress={handleLockNow}
            />
          )}
          <Button
            variant="secondary"
            size="lg"
            fullWidth
            title="Esci dall'account"
            icon={<LogOut size={20} color={colors.text} />}
            onPress={handleLogout}
          />
          <Pressable
            style={({ pressed }) => [
              styles.dangerOutlineButton,
              { opacity: pressed ? 0.75 : 1 },
            ]}
            onPress={() => setConfirmDeleteVisible(true)}
            accessibilityRole="button"
          >
            <Trash2 size={18} color={colors.negative} style={{ marginRight: spacing.sm }} />
            <ThemedText variant="bodyMedium" color={colors.negative}>
              Elimina account e dati
            </ThemedText>
          </Pressable>
        </View>

        {logoutError && (
          <ThemedText variant="caption" color={colors.negative} style={styles.errorText} role="alert">
            {logoutError}
          </ThemedText>
        )}
      </View>

      <Modal
        visible={confirmDeleteVisible}
        transparent
        animationType="fade"
        onRequestClose={() => { if (!deletingAccount) setConfirmDeleteVisible(false); }}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard} accessibilityViewIsModal>
            <ThemedText variant="title" style={{ marginBottom: spacing.sm }} role="heading">
              Eliminare account e dati?
            </ThemedText>
            <ThemedText variant="body" color={colors.textSecondary} style={{ marginBottom: spacing.lg }}>
              Questa azione rimuove definitivamente portafogli, transazioni, storico, impostazioni e revoca eventuali collegamenti Scalable Capital. Non è reversibile.
            </ThemedText>
            <View style={{ flexDirection: 'row', gap: spacing.sm }}>
              <View style={{ flex: 1 }}>
                <Button
                  variant="secondary"
                  size="md"
                  fullWidth
                  title="Annulla"
                  disabled={deletingAccount}
                  onPress={() => setConfirmDeleteVisible(false)}
                />
              </View>
              <View style={{ flex: 1 }}>
                <Pressable
                  style={({ pressed }) => [
                    styles.dangerOutlineButton,
                    { height: 44, marginTop: 0, opacity: pressed || deletingAccount ? 0.7 : 1 },
                  ]}
                  onPress={() => void handleDeleteAccount()}
                  disabled={deletingAccount}
                  accessibilityRole="button"
                >
                  {deletingAccount ? (
                    <ActivityIndicator size="small" color={colors.negative} />
                  ) : (
                    <ThemedText variant="bodyMedium" color={colors.negative}>
                      Elimina
                    </ThemedText>
                  )}
                </Pressable>
              </View>
            </View>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const getStyles = (colors: ThemeColors) => StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  content: {
    ...contentColumn,
    flex: 1,
    paddingHorizontal: spacing.screenPaddingHorizontal,
    paddingTop: spacing.xxl,
    alignItems: 'center',
  },
  avatarContainer: {
    width: 104,
    height: 104,
    borderRadius: radii.round,
    backgroundColor: colors.card,
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: spacing.lg,
    borderWidth: 1,
    borderColor: colors.border,
    ...continuousCurve,
  },
  emailText: {
    marginBottom: spacing.xxxl,
    textAlign: 'center',
  },
  menuCard: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: colors.card,
    borderRadius: radii.md,
    ...continuousCurve,
    borderWidth: 1,
    borderColor: colors.border,
    overflow: 'hidden',
    marginBottom: spacing.xxl,
  },
  menuRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.lg,
    minHeight: 52,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  menuLeft: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  buttonWrapper: {
    width: '100%',
    maxWidth: 420,
  },
  errorText: {
    marginTop: spacing.md,
    textAlign: 'center',
  },
  dangerOutlineButton: {
    height: 50,
    borderRadius: radii.round,
    borderWidth: 1,
    borderColor: colors.negative,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: spacing.xs,
    paddingHorizontal: spacing.lg,
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: colors.overlay,
    justifyContent: 'center',
    padding: spacing.lg,
  },
  modalCard: {
    backgroundColor: colors.card,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.xl,
    maxWidth: 420,
    width: '100%',
    alignSelf: 'center',
    ...continuousCurve,
  },
});
