import { useSegments } from 'expo-router';
import { layout } from '../theme/layout';
import { useWideLayout } from './useWideLayout';

/** Spazio occupato dalla barra in basso nella schermata corrente: serve a chi galleggia sopra le schermate. */
export const useBottomBarOffset = () => {
  const segments = useSegments() as string[];
  const isWide = useWideLayout();
  return !isWide && segments[0] === '(tabs)' ? layout.tabBarHeight : 0;
};
