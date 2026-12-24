import React from 'react';
import { StatusBar } from 'expo-status-bar';
import { Stack, useRouter, useSegments, ThemeProvider as ExpoThemeProvider, DefaultTheme, DarkTheme } from 'expo-router';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { View, AppState, AppStateStatus, ActivityIndicator, Platform } from 'react-native';
import { Lock } from '../components/icons';

import '../global.css';
import { ThemeProvider, useAppTheme } from '../theme/ThemeContext';
import { spacing } from '../theme/spacing';
import { radii, continuousCurve } from '../theme/radius';
import { Button } from '../components/ui/Button';
import { ThemedText } from '../components/ui/ThemedText';
import { auth, signOutAndClearData, db } from '../config/firebase';
import { collection, doc, setDoc, addDoc, getDoc } from 'firebase/firestore';
import { onAuthStateChanged, User } from 'firebase/auth';
import { PortfolioSkeleton } from '../components/PortfolioSkeleton';
import { UpdatePrompt } from '../components/UpdatePrompt';
import { InstallPrompt } from '../components/InstallPrompt';
import { useBiometrics } from '../hooks/useBiometrics';
import { subscribeAppLockRequest } from '../utils/appLock';
import * as taxLossTracker from '../utils/taxLossTracker';
import * as wealthTax from '../utils/wealthTax';
import * as savingsPlansRebalance from '../utils/savingsPlansRebalance';
import * as periodPerformance from '../utils/periodPerformance';
import * as priceAlerts from '../utils/priceAlerts';
import * as xirr from '../utils/xirr';
import * as portfolioHealthCheck from '../utils/portfolioHealthCheck';
import * as priceHistory from '../utils/priceHistory';
import * as historyBackfill from '../utils/historyBackfill';
import * as portfolioManager from '../utils/portfolioManager';
import * as pacCalculator from '../utils/pacCalculator';
import * as cashInterest from '../utils/cashInterest';
import * as formatters from '../utils/formatters';
import * as webauthn from '../utils/webauthn';
import * as scalableMcp from '../services/scalableMcp';

if ((__DEV__ || process.env.EXPO_PUBLIC_E2E === 'true') && typeof window !== 'undefined') {
  (window as unknown as { __FINANCE_UTILS__?: Record<string, unknown> }).__FINANCE_UTILS__ = {
    auth,
    db,
    firestore: { collection, doc, setDoc, addDoc, getDoc },
    taxLossTracker,
    wealthTax,
    savingsPlansRebalance,
    periodPerformance,
    priceAlerts,
    xirr,
    portfolioHealthCheck,
    priceHistory,
    historyBackfill,
    portfolioManager,
    pacCalculator,
    cashInterest,
    formatters,
    webauthn,
    scalableMcp,
  };
}

function InnerLayout() {
  const [user, setUser] = React.useState<User | null>(null);
  const [loading, setLoading] = React.useState(true);
  const router = useRouter();
  const segments = useSegments();
  const { colors, theme } = useAppTheme();

  const CustomTheme = {
    ...(theme === 'dark' ? DarkTheme : DefaultTheme),
    colors: {
      ...(theme === 'dark' ? DarkTheme.colors : DefaultTheme.colors),
      background: colors.background,
      card: colors.card,
      text: colors.text,
      border: colors.border,
    },
  };

  const { isEnabled, isLoading: biometricLoading, authenticate } = useBiometrics(user?.uid);
  const [isUnlocked, setIsUnlocked] = React.useState(false);
  const [unlocking, setUnlocking] = React.useState(false);
  const [unlockError, setUnlockError] = React.useState<string | null>(null);

  React.useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (u) => {
      setUser(u);
      setIsUnlocked(false);
      setLoading(false);
    });
    return unsubscribe;
  }, []);

  React.useEffect(() => {
    return subscribeAppLockRequest(() => {
      if (isEnabled) {
        setIsUnlocked(false);
      }
    });
  }, [isEnabled]);

  React.useEffect(() => {
    const handleAppStateChange = (nextAppState: AppStateStatus) => {
      if (nextAppState === 'background' || nextAppState === 'inactive') {
        if (isEnabled) {
          setIsUnlocked(false);
        }
      }
    };

    const subscription = AppState.addEventListener('change', handleAppStateChange);
    return () => {
      subscription.remove();
    };
  }, [isEnabled]);

  // Su Web/PWA AppState non copre inattività o cambio scheda prolungato: riblocca dopo 5 min idle o >60s nascosta
  React.useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined' || typeof document === 'undefined') return;
    if (!user || !isEnabled || !isUnlocked) return;

    const WEB_IDLE_LOCK_MS = 5 * 60 * 1000;
    const WEB_HIDDEN_LOCK_MS = 60 * 1000;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let hiddenAt: number | null = null;

    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        setIsUnlocked(false);
      }, WEB_IDLE_LOCK_MS);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
      } else if (document.visibilityState === 'visible') {
        if (hiddenAt !== null && Date.now() - hiddenAt >= WEB_HIDDEN_LOCK_MS) {
          setIsUnlocked(false);
          return;
        }
        hiddenAt = null;
        resetIdleTimer();
      }
    };

    const events: (keyof WindowEventMap)[] = ['pointerdown', 'keydown', 'touchstart', 'scroll'];
    events.forEach(ev => window.addEventListener(ev, resetIdleTimer, { passive: true }));
    document.addEventListener('visibilitychange', handleVisibilityChange);
    resetIdleTimer();

    return () => {
      if (idleTimer) clearTimeout(idleTimer);
      events.forEach(ev => window.removeEventListener(ev, resetIdleTimer));
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [user, isEnabled, isUnlocked]);

  const isLocked = Boolean(!loading && !biometricLoading && user && isEnabled && !isUnlocked);

  // Su iOS/Android il prompt biometrico parte da solo; sul web la passkey (WebAuthn) richiede un
  // gesto dell'utente, quindi si aspetta il tocco su "Sblocca"
  React.useEffect(() => {
    if (isLocked && Platform.OS !== 'web') {
      let isSubscribed = true;
      authenticate().then(success => {
        if (isSubscribed && success) {
          setIsUnlocked(true);
        }
      });
      return () => {
        isSubscribed = false;
      };
    }
  }, [isLocked, authenticate]);

  React.useEffect(() => {
    if (loading || biometricLoading) return;

    const inAuthGroup = (segments[0] as string) === '(auth)' || segments[0] === 'login';

    if (!user && !inAuthGroup) {
      router.replace('/login');
    } else if (user && inAuthGroup) {
      router.replace('/');
    }

  }, [user, loading, biometricLoading, segments, router]);

  const unlock = async () => {
    if (unlocking) return;
    setUnlocking(true);
    setUnlockError(null);
    const success = await authenticate();
    setUnlocking(false);
    if (success) {
      setIsUnlocked(true);
    } else {
      setUnlockError('Sblocco non riuscito. Riprova.');
    }
  };

  const signOutFromLock = async () => {
    setUnlockError(null);
    try {
      await signOutAndClearData();
    } catch (error) {
      console.warn('Errore logout:', error);
      setUnlockError('Uscita non riuscita. Riprova.');
    }
  };

  const renderContent = () => {
    if (loading || biometricLoading) {
      // Utente già noto come disconnesso: niente scheletro del portafoglio, si sta andando al login
      const signedOut = !loading && !user;
      return (
        <SafeAreaView style={{ flex: 1, backgroundColor: colors.background }} edges={['top', 'left', 'right']}>
          {signedOut ? (
            <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
              <ActivityIndicator color={colors.textSecondary} />
            </View>
          ) : (
            <PortfolioSkeleton />
          )}
        </SafeAreaView>
      );
    }

    if (isLocked) {
      return (
        <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: colors.background, paddingHorizontal: spacing.lg }}>
          <View style={{ width: 96, height: 96, borderRadius: radii.round, backgroundColor: colors.card, justifyContent: 'center', alignItems: 'center', marginBottom: spacing.xl, ...continuousCurve }} aria-hidden>
            <Lock size={44} color={colors.text} />
          </View>
          <ThemedText variant="title" style={{ marginBottom: spacing.sm, textAlign: 'center' }} role="heading">
            App bloccata
          </ThemedText>
          <ThemedText variant="body" color={colors.textSecondary} style={{ marginBottom: spacing.xxxl, textAlign: 'center', maxWidth: 360, paddingHorizontal: spacing.lg }}>
            {Platform.OS === 'web'
              ? 'Usa la passkey di questo dispositivo per vedere il tuo portafoglio.'
              : 'Usa Face ID, impronta o il codice del dispositivo per vedere il tuo portafoglio.'}
          </ThemedText>
          <View style={{ width: '100%', maxWidth: 420, gap: spacing.md }}>
            <Button
              variant="primary"
              size="lg"
              fullWidth
              title="Sblocca"
              loading={unlocking}
              onPress={() => void unlock()}
            />
            <Button
              variant="secondary"
              size="lg"
              fullWidth
              title="Esci dall'account"
              disabled={unlocking}
              onPress={() => void signOutFromLock()}
            />
            {unlockError && (
              <ThemedText variant="caption" color={colors.negative} style={{ textAlign: 'center', marginTop: spacing.xs }} role="alert">
                {unlockError}
              </ThemedText>
            )}
          </View>
        </View>
      );
    }

    return (
      <>
        <Stack
          screenOptions={{
            headerShown: false,
            contentStyle: { backgroundColor: colors.background },
          }}
        >
          <Stack.Screen name="login" />
          <Stack.Screen name="(tabs)" />
          <Stack.Screen name="search" options={{ presentation: 'modal' }} />
          <Stack.Screen name="manage-groups" options={{ presentation: 'modal' }} />
          <Stack.Screen name="manage-portfolios" options={{ presentation: 'modal' }} />
          <Stack.Screen name="add-transaction" options={{ presentation: 'modal' }} />
          <Stack.Screen name="edit-transaction" options={{ presentation: 'modal' }} />
          <Stack.Screen name="profile" options={{ presentation: 'modal' }} />
          <Stack.Screen name="settings" />
          <Stack.Screen name="pac-calculator" />
          <Stack.Screen name="health-check" />
          <Stack.Screen name="asset/[id]" />
        </Stack>
        <UpdatePrompt />
        <InstallPrompt />
      </>
    );
  };

  return (
    <SafeAreaProvider style={{ flex: 1, backgroundColor: colors.background }}>
      <ExpoThemeProvider value={CustomTheme}>
        <StatusBar style={theme === 'dark' ? "light" : "dark"} />
        {renderContent()}
      </ExpoThemeProvider>
    </SafeAreaProvider>
  );
}

export default function RootLayout() {
  return (
    <ThemeProvider>
      <InnerLayout />
    </ThemeProvider>
  );
}
