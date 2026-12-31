import { test, expect } from './fixtures';
import { loginViaEmulator } from './helpers/auth';

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
const ISIN = 'IE00B4L5Y983';

const daysAgo = (days: number) => {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** 100 → 98 fino al secondo acquisto, poi sale fino a 104. Sette giorni fa la borsa è chiusa: vale il prezzo del giorno prima */
const closes = Array.from({ length: 41 }, (_, i) => 40 - i).map(ago => ({
  date: daysAgo(ago),
  close: ago === 40 ? 100 : ago >= 20 ? 98 : 98 + ((20 - (ago === 7 ? 8 : ago)) * 6) / 20,
}));

/** Storico salvato: un punto per ogni giorno di borsa aperta, quindi non sette giorni fa */
const history = closes
  .map((c, i) => ({ ...c, ago: 40 - i }))
  .filter(c => c.ago !== 7 && c.ago !== 0)
  .map(c => ({ date: c.date, invested: (c.ago > 20 ? 1 : 10) * c.close, costBasis: c.ago > 20 ? 100 : 982, cash: 0, complete: true }));

test('Etichette del rendimento in tutte le viste temporali, con un portafoglio di 40 giorni', async ({ page }, testInfo) => {
  await page.route('**/us-central1/*', async route => {
    const isCloses = route.request().url().endsWith('/getWeeklyCloses');
    const result = isCloses ? { series: { [ISIN]: { currency: 'EUR', source: 'scalable', points: closes } } } : {};
    await route.fulfill({ status: 200, headers: CORS, contentType: 'application/json', body: JSON.stringify({ result }) });
  });

  await loginViaEmulator(page);
  // 1 quota a 100 e poi 9 a 98: 982 € versati, 1.040 € oggi. Sul capitale +5,91%, TWR 104/100 = +4,00%
  await page.evaluate(async ({ isin, first, second, points }) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { db, auth, firestore } = (window as any).__FINANCE_UTILS__;
    const { collection, addDoc, setDoc, doc } = firestore;
    const uid = auth.currentUser.uid;
    const tx = (quantity: number, purchasePrice: number, date: string) => addDoc(collection(db, 'portfolios', uid, 'transactions'), {
      symbol: isin, isin, name: 'MSCI World', quantity, purchasePrice, date, type: 'BUY', currency: 'EUR', groups: ['Generale'], source: 'scalable_mcp',
    });
    await tx(1, 100, first);
    await tx(9, 98, second);
    await Promise.all(points.map(p => setDoc(doc(db, 'portfolios', uid, 'history', p.date), p)));
    await setDoc(doc(db, 'portfolios', uid, 'settings', 'scalable_quotes'), {
      [isin]: { symbol: isin, shortName: 'MSCI World', regularMarketPrice: 104, regularMarketChange: 0.3, regularMarketChangePercent: 0.29, hasDailyChange: true, currency: 'EUR', source: 'scalable', updatedAt: new Date().toISOString() },
    });
  }, { isin: ISIN, first: daysAgo(40), second: daysAgo(20), points: history });
  await page.goto('/');

  await expect(page.getByText('+€58,00 (+5,91%) sul capitale investito')).toBeVisible({ timeout: 20000 });
  const note = page.getByText(/^TWR: rendimento ponderato per il tempo/);
  const open = async (tab: string) => {
    await page.getByRole('tab', { name: tab, exact: true }).click();
    if (tab !== '1G') await expect(note).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`${tab}.png`) });
  };

  await open('1G');
  await expect(note).toHaveCount(0);

  // Il portafoglio esisteva già: importo del periodo e TWR, con lo stesso importo sotto il grafico.
  // Per 1S manca il punto del giorno iniziale: si parte dalla chiusura precedente
  await open('1S');
  await expect(page.getByText('Ultima settimana +€24,00 (+2,36% TWR)')).toBeVisible();
  await expect(page.getByText('+€24,00 di guadagno rispetto a 7 giorni fa')).toBeVisible();
  await open('1M');
  await expect(page.getByText('Ultimo mese +€60,00 (+6,12% TWR)')).toBeVisible();
  await expect(page.getByText('+€60,00 di guadagno rispetto a un mese fa')).toBeVisible();
  // Gruppi e titoli: 60 € su 98 € iniziali + 882 € comprati nel periodo
  await expect(page.getByText('1M +€60,00 (+6,12%)')).toBeVisible();

  // Portafoglio nato nel periodo: stesso importo del totale, quindi resta solo la percentuale
  await open('1A');
  await expect(page.getByText(/^Ultimo anno \(primo acquisto .+\) \+4,00% TWR$/)).toBeVisible();
  await expect(page.getByText(/^\+€58,00 di guadagno rispetto all?['\s]/)).toBeVisible();
  await open('MAX');
  await expect(page.getByText("Dall'inizio +4,00% TWR")).toBeVisible();
  // Gruppi e titoli hanno la stessa percentuale del rendimento totale, il TWR resta nell'intestazione
  await expect(page.getByText('MAX +€58,00 (+5,91%)')).toBeVisible();
  await expect(page.getByText('+€58,00 (+5,91%)', { exact: true }).last()).toBeVisible();
  await expect(page.getByText(/^\+€58,00 di guadagno dall'inizio/)).toBeVisible();
  await open('YTD');
});

test('Con una vendita e un acquisto di oggi totale, periodi e grafico mostrano lo stesso guadagno', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/us-central1/*', async route => {
    const isCloses = route.request().url().endsWith('/getWeeklyCloses');
    const result = isCloses ? { series: { [ISIN]: { currency: 'EUR', source: 'scalable', points: closes } } } : {};
    await route.fulfill({ status: 200, headers: CORS, contentType: 'application/json', body: JSON.stringify({ result }) });
  });
  await loginViaEmulator(page);
  // 10 quote a 100, 5 vendute a 101, 5 comprate oggi a 103; adesso 104: 25 € sulle quote aperte + 5 € incassati
  const trades = [
    { type: 'BUY', quantity: 10, purchasePrice: 100, date: daysAgo(40) },
    { type: 'SELL', quantity: 5, purchasePrice: 101, date: daysAgo(10) },
    { type: 'BUY', quantity: 5, purchasePrice: 103, date: daysAgo(0) },
  ];
  const points = closes
    .map((c, i) => ({ date: c.date, ago: 40 - i, close: c.close }))
    .filter(c => c.ago > 0)
    .map(c => ({ date: c.date, invested: (c.ago > 10 ? 10 : 5) * c.close, costBasis: c.ago > 10 ? 1000 : 500, cash: 0, complete: true }));
  await page.evaluate(async ({ isin, trades, points }) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { db, auth, firestore } = (window as any).__FINANCE_UTILS__;
    const { collection, addDoc, setDoc, doc } = firestore;
    const uid = auth.currentUser.uid;
    for (const t of trades) {
      await addDoc(collection(db, 'portfolios', uid, 'transactions'), { symbol: isin, isin, name: 'MSCI World', currency: 'EUR', groups: ['Generale'], source: 'scalable_mcp', ...t });
    }
    await Promise.all(points.map(p => setDoc(doc(db, 'portfolios', uid, 'history', p.date), p)));
    await setDoc(doc(db, 'portfolios', uid, 'settings', 'scalable_quotes'), {
      [isin]: { symbol: isin, shortName: 'MSCI World', regularMarketPrice: 104, regularMarketChange: 0.3, regularMarketChangePercent: 0.29, hasDailyChange: true, currency: 'EUR', source: 'scalable', updatedAt: new Date().toISOString() },
    });
  }, { isin: ISIN, trades, points });
  await page.goto('/');

  // 30 € su 1.515 € comprati in tutto
  await expect(page.getByText('+€30,00 (+1,98%) sul capitale investito')).toBeVisible({ timeout: 20000 });
  await expect(page.getByText('Di cui +€5,00 già incassati con le vendite')).toBeVisible();
  // Oggi: 0,30 € sulle 5 quote già possedute, 1 € sulle 5 comprate a 103
  await expect(page.getByText(/^Oggi \+€6,50 \(\+0,63%\)/).first()).toBeVisible();

  const open = async (tab: string) => {
    await page.getByRole('tab', { name: tab, exact: true }).click();
    await expect(page.getByText(/^TWR: rendimento ponderato per il tempo/)).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`vendita-${tab}.png`) });
  };
  await open('1S');
  await expect(page.getByText(/^Ultima settimana \+€17,00 /)).toBeVisible();
  await expect(page.getByText(/^\+€17,00 di guadagno rispetto a 7 giorni fa/)).toBeVisible();
  await open('1M');
  await expect(page.getByText(/^Ultimo mese \+€50,00 /)).toBeVisible();
  await expect(page.getByText(/^\+€50,00 di guadagno rispetto a un mese fa/)).toBeVisible();
  await open('MAX');
  await expect(page.getByText("Dall'inizio +5,00% TWR")).toBeVisible();
  await expect(page.getByText(/^\+€30,00 di guadagno dall'inizio/)).toBeVisible();
  await expect(page.getByText('MAX +€30,00 (+1,98%)')).toBeVisible();
  await expect(page.getByText('+€30,00 (+1,98%)', { exact: true })).toBeVisible();
  await page.getByText('+€30,00 (+1,98%)', { exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('vendita-gruppi.png') });
});
