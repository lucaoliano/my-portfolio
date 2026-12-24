import { useWindowDimensions } from 'react-native';
import { layout } from '../theme/layout';

/** true da 1024 px: barra laterale e panoramica a due colonne. */
export const useWideLayout = () => useWindowDimensions().width >= layout.wide;
