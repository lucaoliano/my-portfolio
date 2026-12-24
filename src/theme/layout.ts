/** Larghezze per desktop: sotto `wide` l'app si comporta come sul telefono. */
export const layout = {
  wide: 1024,
  dashboardMaxWidth: 1120,
  contentMaxWidth: 720,
  sidebarWidth: 224,
  tabBarHeight: 60,
} as const;

/** Colonna centrata per moduli, elenchi e rendiconti. */
export const contentColumn = {
  width: '100%',
  maxWidth: layout.contentMaxWidth,
  alignSelf: 'center',
} as const;

export const dashboardColumn = { ...contentColumn, maxWidth: layout.dashboardMaxWidth } as const;
