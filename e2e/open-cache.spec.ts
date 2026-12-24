import { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { loginViaEmulator } from './helpers/auth';

// Apertura con la sincronizzazione automatica: si vedono subito gli ultimi prezzi salvati,
// e da quei prezzi provvisori non deve nascere nessun documento di storico.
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

const historyDocs = async (uid: string): Promise<{ fields: { invested: { doubleValue?: number; integerValue?: string } } }[]> => {
  const res = await fetch(`${DOCS}${uid}/history`, { headers: ADMIN });
  if (!res.ok) throw new Error(await res.text());
  return (await res.json()).documents ?? [];
};

const quote = (symbol: string, price: number, updatedAt: string) => ({
  symbol, shortName: symbol, regularMarketPrice: price, regularMarketChangePercent: 1, regularMarketChange: 2,
  hasDailyChange: true, currency: 'EUR', updatedAt,
});

/** Utente con un conto Scalable collegato, sync automatica attiva e prezzi salvati due ore fa. */
const seed = async (page: Page, symbols: string[]) => {
  const uid = await loginViaEmulator(page);
  await page.goto('about:blank');
  const old = new Date(Date.now() - 2 * 3600_000).toISOString();
  for (const [i, symbol] of symbols.entries()) {
    await put(`${uid}/transactions/t${i}`, {
      symbol, isin: symbol, name: symbol, quantity: 12, purchasePrice: 150, currency: 'EUR',
      date: '2025-03-10', type: 'BUY', groups: ['Generale'], source: 'scalable_mcp',
    });
  }
  await put(`${uid}/settings/scalable_quotes`, { [symbols[0]]: quote(symbols[0], 210, old) });
  await put(`${uid}/settings/integration_scalable`, {
    enabled: true, status: 'connected', cashBalance: 0, autoSync: true, lastSyncedAt: old,
  });
  return uid;
};

/** Intercetta le callable: la sync resta appesa finché il test non chiama release(). */
const holdSync = async (page: Page, onRelease: () => Promise<void>) => {
  const calls: string[] = [];
  let release = () => {};
  const released = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/us-central1/*', async route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const name = route.request().url().split('/').pop()!;
    calls.push(name);
    let result: object = {};
    if (name === 'syncScalablePortfolio') {
      await released;
      await onRelease();
      result = {
        success: true, importedCount: 0, updatedCount: 1, totalTransactions: 1,
        syncedAt: new Date().toISOString(), incompleteSections: ['piani di accumulo'],
      };
    }
    await route.fulfill({ status: 200, headers: CORS, json: { result } });
  });
  return { calls, release };
};

test('mostra i prezzi salvati durante la sync, senza registrarli nello storico', async ({ page }) => {
  const uid = await seed(page, ['US0378331005']);
  const sync = await holdSync(page, () =>
    put(`${uid}/settings/scalable_quotes`, { US0378331005: quote('US0378331005', 220, new Date().toISOString()) })
  );
  await page.goto('/');

  await expect(page.getByText(/€2\.520,00/).first()).toBeVisible({ timeout: 20000 });
  await expect(page.getByText(/Sincronizzazione automatica con Scalable in corso/)).toBeVisible();
  // Più dei 2 s di attesa prima del salvataggio dello storico
  await page.waitForTimeout(4000);
  expect(await historyDocs(uid)).toHaveLength(0);
  expect(sync.calls).toContain('syncScalablePortfolio');
  expect(sync.calls.filter(n => n === 'getQuotes' || n === 'getDailyChanges')).toHaveLength(0);

  sync.release();
  await expect(page.getByText(/€2\.640,00/).first()).toBeVisible({ timeout: 20000 });
  await expect(page.getByText(/Sincronizzazione parziale/)).toBeVisible();
  // Controprova: con i prezzi aggiornati lo storico si scrive
  await expect.poll(async () => (await historyDocs(uid)).map(d => Number(d.fields.invested.doubleValue ?? d.fields.invested.integerValue)), { timeout: 15000 })
    .toContain(2640);
});

test('con prezzi salvati incompleti aspetta la sync invece di mostrare un totale sbagliato', async ({ page }) => {
  const uid = await seed(page, ['US0378331005', 'IE00B4L5Y983']);
  const fresh = new Date().toISOString();
  const sync = await holdSync(page, () =>
    put(`${uid}/settings/scalable_quotes`, {
      US0378331005: quote('US0378331005', 220, fresh),
      IE00B4L5Y983: quote('IE00B4L5Y983', 100, fresh),
    })
  );
  await page.goto('/');

  await expect.poll(() => sync.calls, { timeout: 20000 }).toContain('syncScalablePortfolio');
  await page.waitForTimeout(3000);
  await expect(page.getByText('Bilancio totale')).toHaveCount(0);
  expect(await historyDocs(uid)).toHaveLength(0);

  sync.release();
  await expect(page.getByText(/€3\.840,00/).first()).toBeVisible({ timeout: 20000 });
});
