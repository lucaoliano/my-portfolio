import { Tabs } from 'expo-router';
import { AppTabBar } from '../../components/navigation/AppTabBar';
import { useAppTheme } from '../../theme/ThemeContext';
import { useWideLayout } from '../../hooks/useWideLayout';

export default function TabsLayout() {
  const { colors } = useAppTheme();
  const isWide = useWideLayout();

  return (
    <Tabs
      tabBar={props => <AppTabBar {...props} />}
      screenOptions={{
        headerShown: false,
        sceneStyle: { backgroundColor: colors.background },
        tabBarPosition: isWide ? 'left' : 'bottom',
      }}
    >
      <Tabs.Screen name="index" options={{ title: 'Panoramica' }} />
      <Tabs.Screen name="analisi" options={{ title: 'Analisi' }} />
      <Tabs.Screen name="fisco" options={{ title: 'Fisco' }} />
      <Tabs.Screen name="altro" options={{ title: 'Altro' }} />
    </Tabs>
  );
}
