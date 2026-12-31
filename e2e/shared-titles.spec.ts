import { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { loginViaEmulator } from './helpers/auth';

const DOCS = 'http://127.0.0.1:8080/v1/projects/finance-95e5d/databases/(default)/documents/portfolios/';
const ADMIN = { Authorization: 'Bearer owner', 'Content-Type': 'application/json' };
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
const ISIN = 'IE00B4L5Y983';

const toValue = (x: unknown): unknown => {
  if (Array.isArray(x)) return { arrayValue: { values: x.map(toValue) } };
  if (typeof x === 'object' && x !== null) return { mapValue: { fields: toFields(x) } };
  if (typeof x === 'boolean') return { booleanValue: x };
  if (typeof x === 'number') return { doubleValue: x };
  return { stringValue: x };
};
const toFields = (o: object) => Object.fromEntries(Object.entries(o).map(([k, x]) => [k, toValue(x)]));
const put = async (path: string, data: object) => {
  const res = await fetch(DOCS + path, { method: 'PATCH', headers: ADMIN, body: JSON.stringify({ fields: toFields(data) }) });
  if (!res.ok) throw new Error(await res.text());
};

const daysAgo = (days: number) => {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** Stesso titolo in due portafogli: 10 quote del conto Scalable a 100, 4 di Maria inserite a mano a 80. Adesso 110. */
const seed = async (page: Page, mariaSource: object = {}) => {
  const uid = await loginViaEmulator(page);
  await page.goto('about:blank');
  await page.route('**/us-central1/*', async route => {
    const isCloses = route.request().url().endsWith('/getWeeklyCloses');
    const points = [{ date: daysAgo(60), close: 100 }, { date: daysAgo(30), close: 80 }, { date: daysAgo(1), close: 110 }];
    const result = isCloses ? { series: { [ISIN]: { currency: 'EUR', source: 'scalable', points } } } : {};
    await route.fulfill({ status: 200, headers: CORS, contentType: 'application/json', body: JSON.stringify({ result }) });
  });
  const buy = { symbol: ISIN, isin: ISIN, name: 'MSCI World', type: 'BUY', currency: 'EUR', groups: ['Generale'] };
  await put(`${uid}/transactions/mine`, { ...buy, quantity: 10, purchasePrice: 100, date: daysAgo(60), source: 'scalable_mcp', scalablePortfolioId: 'dep' });
  await put(`${uid}/transactions/hers`, { ...buy, quantity: 4, purchasePrice: 80, date: daysAgo(30), portfolioId: 'maria', ...mariaSource });
  await put(`${uid}/settings/preferences`, {
    groups: ['Generale'], defaultPortfolioId: 'default',
    portfolios: [{ id: 'default', name: 'Principale', groups: ['Generale'] }, { id: 'maria', name: 'Maria', groups: ['Generale'] }],
  });
  await put(`${uid}/settings/scalable_quotes`, {
    [ISIN]: { symbol: ISIN, shortName: 'MSCI World', regularMarketPrice: 110, regularMarketChange: 0, regularMarketChangePercent: 0, hasDailyChange: true, currency: 'EUR', updatedAt: new Date().toISOString() },
  });
  await put(`${uid}/settings/integration_scalable`, {
    enabled: true, status: 'connected', autoSync: false, lastSyncedAt: new Date().toISOString(), syncedPortfolioId: 'dep', cashBalance: 0,
  });
  return uid;
};

test('stesso titolo in due portafogli: ogni scheda ha il suo rendimento', async ({ page }) => {
  await seed(page);
  await page.goto('/');
  await expect(page.getByLabel('Bilancio totale €1.540,00')).toBeVisible({ timeout: 20000 });
  await page.getByRole('tab', { name: 'MAX', exact: true }).click();
  // Principale 10 × (110 − 100), Maria 4 × (110 − 80)
  await expect(page.getByText('+€100,00 (+10,00%)', { exact: true })).toBeVisible();
  await expect(page.getByText('+€120,00 (+37,50%)', { exact: true })).toBeVisible();

  await page.getByRole('tab', { name: 'Maria' }).click();
  await expect(page.getByLabel('Maria · Bilancio totale €440,00')).toBeVisible();
  await page.getByRole('tab', { name: 'Principale' }).click();
  await expect(page.getByLabel('Principale · Bilancio totale €1.100,00')).toBeVisible();
});

test('deposito Scalable diviso tra due portafogli: Principale mostra solo la sua parte', async ({ page }) => {
  const uid = await seed(page, { source: 'scalable_mcp', scalablePortfolioId: 'dep' });
  // Totale ufficiale dell'intero deposito
  await put(`${uid}/settings/scalable_portfolio_chart`, {
    portfolioId: 'dep', updatedAt: new Date().toISOString(),
    series: [{ timeframe: 'ONE_DAY', dataPoints: [{ valuation: 1541, absoluteReturn: 1 }] }],
  });
  await page.goto('/');
  // Il dato ufficiale vale per "Tutti i portafogli"
  await expect(page.getByLabel('Bilancio totale €1.541,00')).toBeVisible({ timeout: 20000 });
  await page.getByRole('tab', { name: 'Principale' }).click();
  await expect(page.getByLabel('Principale · Bilancio totale €1.100,00')).toBeVisible();
});

test('vendita da un portafoglio: conta solo le quote di quel portafoglio', async ({ page }) => {
  await seed(page);
  await page.goto('/');
  await expect(page.getByLabel('Bilancio totale €1.540,00')).toBeVisible({ timeout: 20000 });
  await page.goto(`/add-transaction?symbol=${ISIN}&name=MSCI%20World&portfolioId=maria`);
  await page.getByRole('radio', { name: 'Vendita' }).click();
  await page.getByLabel('Quantità').fill('6');
  await page.getByText('Maria', { exact: true }).click();
  await expect(page.getByText(/risultano 4 quote in questo portafoglio/)).toBeVisible();
  await page.getByText('Principale', { exact: true }).click();
  await expect(page.getByText(/quote in questo portafoglio/)).toHaveCount(0);
});

test('passaggio al conto italiano Scalable: vendita e riacquisto identici non cambiano rendimento e prezzo medio', async ({ page }, testInfo) => {
  const uid = await seed(page);
  const leg = { symbol: ISIN, isin: ISIN, name: 'MSCI World', currency: 'EUR', groups: ['Generale'], quantity: 10, purchasePrice: 90, date: daysAgo(10), source: 'scalable_mcp', scalablePortfolioId: 'dep' };
  await put(`${uid}/transactions/out`, { ...leg, type: 'SELL' });
  await put(`${uid}/transactions/in`, { ...leg, type: 'BUY' });
  await page.goto('/');
  await expect(page.getByLabel('Bilancio totale €1.540,00')).toBeVisible({ timeout: 20000 });
  await expect(page.getByText(/già incassati con le vendite/)).toHaveCount(0);
  await page.getByRole('tab', { name: 'MAX', exact: true }).click();
  const card = page.getByText('+€100,00 (+10,00%)', { exact: true });
  await expect(card).toBeVisible();
  await card.click();
  await expect(page.getByTestId('metric-average-price')).toHaveText('€100,00');
  await expect(page.getByText('Passaggio di conto: non conteggiato')).toHaveCount(2);
  await page.getByText('Passaggio di conto: non conteggiato').first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('passaggio.png') });
});

test('titolo venduto del tutto: conta nel totale ma non nella percentuale del gruppo', async ({ page }) => {
  const uid = await seed(page);
  const SOLD = 'IE00B4ND3602';
  await page.route('**/us-central1/*', async route => {
    const isCloses = route.request().url().endsWith('/getWeeklyCloses');
    const points = [{ date: daysAgo(60), close: 100 }, { date: daysAgo(30), close: 80 }, { date: daysAgo(1), close: 110 }];
    const one = { currency: 'EUR', source: 'scalable', points };
    const result = isCloses ? { series: { [ISIN]: one, [SOLD]: one } } : {};
    await route.fulfill({ status: 200, headers: CORS, contentType: 'application/json', body: JSON.stringify({ result }) });
  });
  const sold = { symbol: SOLD, isin: SOLD, name: 'Oro', currency: 'EUR', groups: ['Generale'], quantity: 5, source: 'scalable_mcp', scalablePortfolioId: 'dep' };
  await put(`${uid}/transactions/sold-in`, { ...sold, type: 'BUY', purchasePrice: 100, date: daysAgo(60) });
  await put(`${uid}/transactions/sold-out`, { ...sold, type: 'SELL', purchasePrice: 80, date: daysAgo(30) });
  await page.goto('/');
  await page.getByRole('tab', { name: 'Principale' }).click();
  // Totale: 100 € sulle quote aperte e -100 € incassati
  await expect(page.getByText('Di cui -€100,00 già incassati con le vendite')).toBeVisible({ timeout: 20000 });
  await page.getByRole('tab', { name: 'MAX', exact: true }).click();
  await expect(page.getByText('MAX +€100,00 (+10,00%)')).toBeVisible();
  await expect(page.getByText('+€100,00 (+10,00%)', { exact: true })).toBeVisible();
  await expect(page.getByText('1 titolo venduto escluso')).toBeVisible();
});
