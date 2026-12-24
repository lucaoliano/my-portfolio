import { useState } from 'react';
import { Text } from 'react-native';
import { useRouter } from 'expo-router';
import { HubGroup, HubRow, HubScreen } from '../../components/navigation/Hub';
import { Briefcase, Cpu, FolderCog, LogOut, Moon, Settings, Sun, User } from '../../components/icons';
import { useAppTheme } from '../../theme/ThemeContext';
import { useScalableConfig } from '../../hooks/useScalableConfig';
import { useUserSettings } from '../../hooks/useUserSettings';
import { auth, signOutAndClearData } from '../../config/firebase';

export default function MoreHubScreen() {
  const router = useRouter();
  const userId = auth.currentUser?.uid;
  const { colors, theme, preference, toggleTheme } = useAppTheme();
  const { config } = useScalableConfig(userId);
  const { settings } = useUserSettings(userId);
  const [logoutError, setLogoutError] = useState(false);

  const portfolioCount = settings?.portfolios?.length || 1;
  const brokerStatus = !config?.enabled ? undefined : config.status === 'connected' ? 'Collegato' : 'Da ricollegare';

  const logout = async () => {
    setLogoutError(false);
    try {
      await signOutAndClearData();
    } catch (error) {
      console.error('Errore logout:', error);
      setLogoutError(true);
    }
  };

  return (
    <HubScreen title="Altro">
      <HubGroup>
        <HubRow label="Integrazioni broker" value={brokerStatus} Icon={Cpu} onPress={() => router.push('/integrations')} />
        <HubRow label="Gestisci portafogli" value={String(portfolioCount)} Icon={Briefcase} onPress={() => router.push('/manage-portfolios')} />
        <HubRow label="Gestisci gruppi" Icon={FolderCog} onPress={() => router.push('/manage-groups')} />
      </HubGroup>
      <HubGroup>
        <HubRow label="Profilo" Icon={User} onPress={() => router.push('/profile')} />
        <HubRow label="Impostazioni" Icon={Settings} onPress={() => router.push('/settings')} />
        <HubRow
          label="Tema"
          value={preference === 'automatic' ? 'Sistema' : theme === 'dark' ? 'Scuro' : 'Chiaro'}
          Icon={theme === 'dark' ? Sun : Moon}
          accessibilityLabel={`Passa al tema ${theme === 'dark' ? 'chiaro' : 'scuro'}`}
          chevron={false}
          onPress={() => void toggleTheme()}
        />
      </HubGroup>
      <HubGroup>
        <HubRow label="Esci" Icon={LogOut} destructive chevron={false} onPress={() => void logout()} />
      </HubGroup>
      {logoutError && (
        <Text style={{ color: colors.negative, marginTop: 8, fontSize: 13 }} accessibilityRole="alert">
          Uscita non riuscita. Riprova.
        </Text>
      )}
    </HubScreen>
  );
}
