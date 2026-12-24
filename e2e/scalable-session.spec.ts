import { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { loginViaEmulator } from './helpers/auth';

const DOCS = 'http://127.0.0.1:8080/v1/projects/finance-95e5d/databases/(default)/documents/portfolios/';
const ADMIN = { Authorization: 'Bearer owner', 'Content-Type': 'application/json' };
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
const DAY = 24 * 3600_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY).toISOString();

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

/** Intercetta le callable e ne registra i nomi; `failStart` fa fallire l'avvio del collegamento. */
const mockCallables = async (page: Page, failStart = false) => {
  const calls: string[] = [];
  await page.route('**/us-central1/*', async route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const name = route.request().url().split('/').pop()!;
    calls.push(name);
    if (name === 'startScalableDeviceAuth' && failStart) {
      return route.fulfill({ status: 429, headers: CORS, json: { error: { status: 'RESOURCE_EXHAUSTED', message: 'Troppe richieste' } } });
    }
    const result = name === 'startScalableDeviceAuth'
      ? { userCode: 'ABCD-EFGH', verificationUri: 'https://example.com', verificationUriComplete: 'https://example.com', expiresIn: 600, interval: 5 }
      : name === 'pollScalableDeviceAuth' ? { status: 'pending' } : {};
    await route.fulfill({ status: 200, headers: CORS, json: { result } });
  });
  return { calls, starts: () => calls.filter(c => c === 'startScalableDeviceAuth').length };
};

/** Un titolo da €1.000 e €500 di liquidità; `config` completa il documento dell'integrazione. */
const seed = async (page: Page, config: object) => {
  const uid = await loginViaEmulator(page);
  await page.goto('about:blank');
  await put(`${uid}/transactions/a`, {
    symbol: 'IE00B4L5Y983', isin: 'IE00B4L5Y983', name: 'Titolo Attuale', quantity: 10, purchasePrice: 80,
    currency: 'EUR', date: '2025-03-10', type: 'BUY', groups: ['Generale'], source: 'scalable_mcp',
  });
  await put(`${uid}/settings/scalable_quotes`, {
    IE00B4L5Y983: {
      symbol: 'IE00B4L5Y983', shortName: 'Titolo Attuale', regularMarketPrice: 100, regularMarketChangePercent: 0,
      regularMarketChange: 0, hasDailyChange: true, currency: 'EUR', updatedAt: new Date().toISOString(),
    },
  });
  await put(`${uid}/settings/integration_scalable`, {
    enabled: true, status: 'connected', autoSync: false, includeCashInTotal: true, cashBalance: 500, ...config,
  });
};

const notice = (page: Page) => page.getByTestId('scalable-session-notice');
const balance = (page: Page, value: string) => page.getByLabel(`Bilancio totale €${value}`);

test('sessione scaduta: liquidità e Patrimonio totale restano, con la data dei dati', async ({ page }) => {
  await mockCallables(page);
  await seed(page, { status: 'expired', lastSyncedAt: '2025-03-08T12:00:00.000Z' });
  await page.goto('/');

  await expect(balance(page, '1.500,00')).toBeVisible({ timeout: 20000 });
  await expect(page.getByTestId('net-worth')).toContainText('Patrimonio totale€1.500,00');
  await expect(page.getByTestId('net-worth-cash')).toContainText('Liquidità€500,00');
  await expect(page.getByLabel(/^Liquidità Scalable €500,00/)).toBeVisible();
  await expect(notice(page)).toContainText(/Sessione scaduta\. Dati Scalable dell'8 mar alle \d{2}:\d{2}\./);
});

test('sessione scaduta senza data di sincronizzazione: nessuna data inventata', async ({ page }) => {
  await mockCallables(page);
  await seed(page, { status: 'expired' });
  await page.goto('/');

  await expect(notice(page)).toContainText('data non disponibile', { timeout: 20000 });
  await expect(page.getByText(/Invalid Date|NaN/)).toHaveCount(0);
});

test('conto scollegato: nessun dato Scalable', async ({ page }) => {
  await mockCallables(page);
  await seed(page, { enabled: false, status: 'disconnected', lastSyncedAt: daysAgo(1) });
  await page.goto('/');

  await expect(balance(page, '1.000,00')).toBeVisible({ timeout: 20000 });
  await expect(page.getByTestId('net-worth')).toHaveCount(0);
  await expect(page.getByLabel(/^Liquidità Scalable/)).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
});

for (const [label, config] of [
  ['mancano 3 giorni', { sessionStartedAt: daysAgo(4) }],
  ['manca la data di inizio', {}],
] as const) {
  test(`nessun avviso di scadenza se ${label}, e ?reconnect=1 non avvia nulla`, async ({ page }) => {
    const mock = await mockCallables(page);
    await seed(page, config);
    await page.goto('/');
    await expect(balance(page, '1.500,00')).toBeVisible({ timeout: 20000 });
    await expect(notice(page)).toHaveCount(0);

    await page.goto('/integrations/scalable?reconnect=1');
    await expect(page.getByRole('button', { name: 'Sincronizza ora' })).toBeVisible({ timeout: 20000 });
    await expect(page).toHaveURL('/integrations/scalable');
    expect(mock.starts()).toBe(0);
  });
}

test('in scadenza: avviso, Ricollega avvia il codice una sola volta e Annulla lascia il conto collegato', async ({ page }) => {
  const mock = await mockCallables(page);
  await seed(page, { sessionStartedAt: daysAgo(6.5) });
  await page.goto('/');

  await expect(notice(page)).toContainText(/La sessione Scalable scade (oggi|domani) alle \d{2}:\d{2}\./, { timeout: 20000 });
  await notice(page).getByRole('button', { name: 'Ricollega' }).click();
  await expect(page.getByText('ABCD-EFGH')).toBeVisible();
  await expect(page).toHaveURL('/integrations/scalable');
  expect(mock.starts()).toBe(1);

  await page.getByRole('button', { name: 'Annulla' }).click();
  await expect(page.getByText('Conto collegato', { exact: true })).toBeVisible();
  await expect(page.getByText(/Accesso valido al massimo fino a (oggi|domani) alle/)).toBeVisible();
  expect(mock.calls).toContain('cancelScalableDeviceAuth');

  await page.reload();
  await expect(page.getByRole('button', { name: 'Ricollega il conto' })).toBeVisible({ timeout: 20000 });
  await page.goBack();
  await page.goForward();
  await expect(page.getByRole('button', { name: 'Ricollega il conto' })).toBeVisible({ timeout: 20000 });
  expect(mock.starts()).toBe(1);
});

test('avviso di scadenza: si chiude e resta chiuso cambiando schermata', async ({ page }) => {
  await mockCallables(page);
  await seed(page, { sessionStartedAt: daysAgo(6.5) });
  await page.goto('/');

  await page.getByRole('button', { name: 'Chiudi avviso' }).click({ timeout: 20000 });
  await expect(notice(page)).toHaveCount(0);
  await page.getByLabel(/^Liquidità Scalable €/).click();
  await expect(page).toHaveURL('/integrations/scalable');
  await page.goBack();
  await expect(balance(page, '1.500,00')).toBeVisible();
  await expect(notice(page)).toHaveCount(0);
});

test('scaduta: il pulsante in alto avvia il codice una volta, anche dopo il ricaricamento', async ({ page }) => {
  const mock = await mockCallables(page);
  await seed(page, { status: 'expired' });
  await page.goto('/');

  await page.getByRole('button', { name: 'Sessione Scalable scaduta, ricollega il conto' }).click({ timeout: 20000 });
  await expect(page.getByText('ABCD-EFGH')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Ricollega il conto' })).toBeVisible({ timeout: 20000 });
  expect(mock.starts()).toBe(1);
});

test('avvio automatico non riuscito: errore e pulsante manuale', async ({ page }) => {
  const mock = await mockCallables(page, true);
  await seed(page, { status: 'expired' });
  await page.goto('/integrations/scalable?reconnect=1');

  await expect(page.getByText(/Non è stato possibile avviare il collegamento/)).toBeVisible({ timeout: 20000 });
  await expect(page.getByRole('button', { name: 'Ricollega il conto' })).toBeVisible();
  expect(mock.starts()).toBe(1);
});
