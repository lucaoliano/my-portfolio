import { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { loginViaEmulator } from './helpers/auth';

const DOCS = 'http://127.0.0.1:8080/v1/projects/finance-95e5d/databases/(default)/documents/portfolios/';
const ADMIN = { Authorization: 'Bearer owner', 'Content-Type': 'application/json' };
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };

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

const movement = (symbol: string, name: string, quantity: number, price: number, extra: object = {}) => ({
  symbol, isin: symbol, name, quantity, purchasePrice: price, currency: 'EUR', date: '2025-03-10',
  type: 'BUY', groups: ['Generale'], source: 'scalable_mcp', ...extra,
});

/** Un titolo da €1.000 sul conto collegato; `config` completa il documento dell'integrazione. */
const seed = async (page: Page, config: object, extra?: (uid: string) => Promise<void>) => {
  const uid = await loginViaEmulator(page);
  await page.goto('about:blank');
  await put(`${uid}/transactions/a`, movement('IE00B4L5Y983', 'Titolo Attuale', 10, 80, { scalablePortfolioId: 'dep-new' }));
  await put(`${uid}/settings/scalable_quotes`, {
    IE00B4L5Y983: {
      symbol: 'IE00B4L5Y983', shortName: 'Titolo Attuale', regularMarketPrice: 100, regularMarketChangePercent: 0,
      regularMarketChange: 0, hasDailyChange: true, currency: 'EUR', updatedAt: new Date().toISOString(),
    },
  });
  await put(`${uid}/settings/integration_scalable`, {
    enabled: true, status: 'connected', autoSync: false, lastSyncedAt: new Date().toISOString(), ...config,
  });
  await extra?.(uid);
  return uid;
};

test('Patrimonio totale: composizione, percentuali e voci escluse', async ({ page }) => {
  await seed(page, {
    cashBalance: 500,
    includeCashInTotal: true,
    fixedTermBalance: 250,
    wealthPortfolios: [{ id: 'w', name: 'Wealth', valuation: 150 }],
    retirementAccounts: [
      { id: 'r', name: 'Pensione', valuation: 100, currency: 'EUR' },
      { id: 'u', name: 'Conto Estero', valuation: 900, currency: 'USD' },
    ],
  });
  await page.goto('/');

  const card = page.getByTestId('net-worth');
  await expect(card).toBeVisible({ timeout: 20000 });
  await expect(card).toContainText('Patrimonio totale€2.000,00');
  await expect(page.getByTestId('net-worth-securities')).toHaveText('Titoli€1.000,0050,0%');
  await expect(page.getByTestId('net-worth-cash')).toHaveText('Liquidità€500,0025,0%');
  await expect(page.getByTestId('net-worth-fixedTerm')).toHaveText('Vincolati€250,0012,5%');
  await expect(page.getByTestId('net-worth-wealth')).toHaveText('Wealth€150,007,5%');
  await expect(page.getByTestId('net-worth-retirement')).toHaveText('Previdenza€100,005,0%');
  await expect(card).toContainText('Comprende il Bilancio totale (titoli e liquidità) più vincolati, Wealth e previdenza.');
  await expect(card).toContainText('Conto Estero: in USD, non sommato');
  // Il Bilancio totale resta titoli più liquidità
  await expect(page.getByLabel('Bilancio totale €1.500,00')).toBeVisible();
});

test('Patrimonio totale assente con i soli titoli', async ({ page }) => {
  await seed(page, { cashBalance: 0 });
  await page.goto('/');
  await expect(page.getByLabel('Bilancio totale €1.000,00')).toBeVisible({ timeout: 20000 });
  await expect(page.getByTestId('net-worth')).toHaveCount(0);
});

test('i movimenti di un altro deposito escono dalla panoramica ma restano nello zainetto', async ({ page }) => {
  await seed(page, { cashBalance: 0, syncedPortfolioId: 'dep-new' }, async (uid) => {
    await put(`${uid}/transactions/b`, movement('IE00B4L5Y983', 'Titolo Attuale', 5, 70, { scalablePortfolioId: 'dep-old' }));
    await put(`${uid}/transactions/c`, movement('DE0007164600', 'Titolo Vecchio', 4, 100, { scalablePortfolioId: 'dep-old' }));
    await put(`${uid}/transactions/d`, movement('DE0007164600', 'Titolo Vecchio', 2, 130, { scalablePortfolioId: 'dep-old', type: 'SELL', date: `${new Date().getFullYear()}-01-15` }));
  });
  await page.goto('/');

  await expect(page.getByLabel('Bilancio totale €1.000,00')).toBeVisible({ timeout: 20000 });
  await expect(page.getByText('Titolo Vecchio')).toHaveCount(0);

  // Nel dettaglio le quantità sono del solo deposito attuale, ma ogni movimento resta modificabile
  await page.goto('/asset/IE00B4L5Y983?name=Titolo%20Attuale');
  await expect(page.getByTestId('metric-quantity')).toHaveText('10', { timeout: 20000 });
  await expect(page.getByText('Altro deposito Scalable: non conteggiato')).toBeVisible();

  await page.goto('/tax-report');
  await page.getByRole('tab', { name: 'Vendite' }).click();
  await expect(page.getByText(/Titolo Vecchio/).first()).toBeVisible({ timeout: 15000 });
});

test('quantità diverse da Scalable: avviso in panoramica e dettaglio nella pagina del conto', async ({ page }) => {
  await seed(page, {
    cashBalance: 0,
    positionMismatches: [{ isin: 'IE00B4L5Y983', name: 'Titolo Attuale', appQuantity: 10, scalableQuantity: 12.5 }],
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Quantità diverse da Scalable: 1 titolo' }).click();
  await expect(page).toHaveURL('/integrations/scalable');
  await expect(page.getByText("Titolo Attuale: 10 nell'app, 12,5 su Scalable")).toBeVisible();
});

for (const auto of [true, false]) {
  test(`la sincronizzazione ${auto ? 'automatica chiede la modalità auto' : 'manuale chiede quella completa'}`, async ({ page }) => {
    const old = new Date(Date.now() - 2 * 3600_000).toISOString();
    const modes: string[] = [];
    await page.route('**/us-central1/*', async route => {
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
      let result: object = {};
      if (route.request().url().endsWith('/syncScalablePortfolio')) {
        const mode = route.request().postDataJSON().data.mode;
        modes.push(mode);
        result = {
          success: true, mode: mode === 'auto' ? 'quick' : 'full', importedCount: 0, updatedCount: 0,
          totalTransactions: 1, incompleteSections: [], syncedAt: new Date().toISOString(),
        };
      }
      await route.fulfill({ status: 200, headers: CORS, json: { result } });
    });
    await seed(page, { cashBalance: 0, autoSync: auto, lastSyncedAt: old });
    await page.goto('/');

    if (!auto) await page.getByRole('button', { name: 'Sincronizza con Scalable' }).click();
    await expect(page.getByText(auto
      ? 'Scalable sincronizzato: liquidità e quotazioni aggiornate'
      : 'Scalable sincronizzato: portafoglio e liquidità aggiornati')).toBeVisible({ timeout: 20000 });
    expect(modes).toEqual([auto ? 'auto' : 'full']);
  });
}
