import { test, expect } from './fixtures';
import { loginViaEmulator } from './helpers/auth';

test.describe('Fiscal Reports E2E Tests', () => {
  test.beforeEach(async ({ page }) => {
    await loginViaEmulator(page);
  });

  test('Schermata Fiscalità (/tax-report): visualizzazione stato, vendite, zainetto e regole', async ({ page }) => {
    // 1. Inserisce una vendita in perdita per popolare lo zainetto fiscale
    await page.evaluate(async () => {
      const utils = (window as any).__FINANCE_UTILS__;
      const { auth, db, firestore } = utils || {};
      if (auth?.currentUser && firestore) {
        const currentYear = new Date().getFullYear();
        // Acquisto
        await firestore.addDoc(firestore.collection(db, 'portfolios', auth.currentUser.uid, 'transactions'), {
          symbol: 'ENEL.MI',
          name: 'Enel SpA',
          type: 'BUY',
          quantity: 10,
          purchasePrice: 10,
          date: `${currentYear}-01-10`,
          currency: 'EUR',
          portfolioId: 'default',
          groups: ['Generale'],
        });
        // Vendita con minusvalenza
        await firestore.addDoc(firestore.collection(db, 'portfolios', auth.currentUser.uid, 'transactions'), {
          symbol: 'ENEL.MI',
          name: 'Enel SpA',
          type: 'SELL',
          quantity: 5,
          purchasePrice: 7,
          date: `${currentYear}-02-15`,
          currency: 'EUR',
          portfolioId: 'default',
          groups: ['Generale'],
        });
      }
    });

    // 2. Naviga a /tax-report
    await page.goto('/tax-report');
    await expect(page.getByRole('heading', { name: 'Zainetto fiscale' })).toBeVisible({ timeout: 15000 });

    // 3. Verifica presenza delle sezioni principali
    await expect(page.getByText('Minusvalenze disponibili').first()).toBeVisible({ timeout: 10000 });

    // 4. Naviga attraverso le tab: 'Per anno', 'Vendite', 'Regole'
    const perYearTab = page.getByRole('tab', { name: 'Per anno' });
    const salesTab = page.getByRole('tab', { name: 'Vendite' });
    const rulesTab = page.getByRole('tab', { name: 'Regole' });

    if (await perYearTab.isVisible()) {
      await perYearTab.click();
      await page.waitForTimeout(300);
    }

    if (await salesTab.isVisible()) {
      await salesTab.click();
      await expect(salesTab).toHaveAttribute('aria-selected', 'true');
      await expect(page.getByText(/Enel SpA|ENEL.MI/i).first()).toBeVisible();
    }

    if (await rulesTab.isVisible()) {
      await rulesTab.click();
      await expect(rulesTab).toHaveAttribute('aria-selected', 'true');
      await expect(page.getByText('Compensano le minusvalenze')).toBeVisible();
    }
  });

  test('Zainetto diviso per portafoglio: le minusvalenze di due persone non si sommano', async ({ page }) => {
    await page.evaluate(async () => {
      const { auth, db, firestore } = (window as any).__FINANCE_UTILS__;
      const uid = auth.currentUser.uid;
      const year = new Date().getFullYear();
      await firestore.setDoc(firestore.doc(db, 'portfolios', uid, 'settings', 'preferences'), {
        groups: ['Generale'], defaultPortfolioId: 'default',
        portfolios: [{ id: 'default', name: 'Principale', groups: ['Generale'] }, { id: 'maria', name: 'Maria', groups: ['Generale'] }],
      });
      for (const [portfolioId, salePrice] of [['default', 90], ['maria', 70]] as const) {
        const base = { symbol: 'ENEL.MI', name: 'Enel SpA', quantity: 10, currency: 'EUR', portfolioId, groups: ['Generale'] };
        const col = firestore.collection(db, 'portfolios', uid, 'transactions');
        await firestore.addDoc(col, { ...base, type: 'BUY', purchasePrice: 100, date: `${year}-01-10` });
        await firestore.addDoc(col, { ...base, type: 'SELL', purchasePrice: salePrice, date: `${year}-02-15` });
      }
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/tax-report');
    const mine = page.getByRole('tab', { name: /^Principale/ });
    const hers = page.getByRole('tab', { name: /^Maria/ });
    await expect(mine).toHaveAttribute('aria-selected', 'true', { timeout: 15000 });
    await expect(page.getByText('€100,00').first()).toBeVisible();
    await expect(page.getByText('€400,00')).toHaveCount(0);
    await hers.click();
    await expect(hers).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('€300,00').first()).toBeVisible();
    await expect(page.getByText('€100,00')).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath('zainetto.png') });
  });

  test('Bollo e IVAFE divisi per portafoglio: ognuno ha il suo tipo di broker', async ({ page }) => {
    await page.evaluate(async () => {
      const { auth, db, firestore } = (window as any).__FINANCE_UTILS__;
      const uid = auth.currentUser.uid;
      const year = new Date().getFullYear();
      const settings = (id: string) => firestore.doc(db, 'portfolios', uid, 'settings', id);
      await firestore.setDoc(settings('preferences'), {
        groups: ['Generale'], defaultPortfolioId: 'default',
        portfolios: [{ id: 'default', name: 'Principale', groups: ['Generale'] }, { id: 'maria', name: 'Maria', groups: ['Generale'] }],
      });
      // Scelta fatta quando le transazioni a mano erano tutte insieme
      await firestore.setDoc(settings('wealth_tax'), { regimes: { manual: 'bollo' } });
      await firestore.setDoc(settings('scalable_quotes'), {
        'ENEL.MI': { symbol: 'ENEL.MI', shortName: 'Enel', regularMarketPrice: 100, regularMarketChange: 0, regularMarketChangePercent: 0, hasDailyChange: true, currency: 'EUR', updatedAt: new Date().toISOString() },
      });
      for (const [portfolioId, quantity] of [['default', 100], ['maria', 50]] as const) {
        await firestore.addDoc(firestore.collection(db, 'portfolios', uid, 'transactions'), {
          symbol: 'ENEL.MI', name: 'Enel SpA', type: 'BUY', quantity, purchasePrice: 90, date: `${year - 1}-01-10`, currency: 'EUR', portfolioId, groups: ['Generale'],
        });
      }
    });
    await page.goto('/wealth-tax');
    const mine = page.getByRole('radiogroup', { name: /Principale/ });
    const hers = page.getByRole('radiogroup', { name: /Maria/ });
    const foreign = { name: 'Broker estero' };
    const italian = { name: 'Broker italiano' };
    await expect(mine.getByRole('radio', italian)).toHaveAttribute('aria-checked', 'true', { timeout: 15000 });
    await expect(hers.getByRole('radio', italian)).toHaveAttribute('aria-checked', 'true');

    await hers.getByRole('radio', foreign).click();
    // 0,2% di 10.000 € e di 5.000 €
    await expect(page.getByText('€20,00 trattenuti dai broker · €10,00 da versare tu con la dichiarazione')).toBeVisible();
    await page.reload();
    await expect(hers.getByRole('radio', foreign)).toHaveAttribute('aria-checked', 'true', { timeout: 15000 });
    await expect(mine.getByRole('radio', italian)).toHaveAttribute('aria-checked', 'true');
  });

  test('Schermata Imposta di bollo e IVAFE (/wealth-tax): selezione anno e regime fiscale', async ({ page }) => {
    await page.goto('/wealth-tax');
    await expect(page.getByRole('heading', { name: 'Bollo e IVAFE' })).toBeVisible({ timeout: 15000 });

    const currentYear = new Date().getFullYear();
    const prevYear = currentYear - 1;

    // 1. Verifica tab anno in corso
    const currentYearTab = page.getByRole('tab', { name: new RegExp(String(currentYear)) });
    await expect(currentYearTab).toBeVisible();
    await expect(currentYearTab).toHaveAttribute('aria-selected', 'true');

    // 2. Seleziona anno precedente
    const prevYearTab = page.getByRole('tab', { name: String(prevYear) });
    if (await prevYearTab.isVisible()) {
      await prevYearTab.click();
      await expect(prevYearTab).toHaveAttribute('aria-selected', 'true');
      await expect(currentYearTab).toHaveAttribute('aria-selected', 'false');

      // Torna all'anno in corso
      await currentYearTab.click();
      await expect(currentYearTab).toHaveAttribute('aria-selected', 'true');
    }

    // 3. Verifica presenza della stima delle imposte o messaggio informativo
    const contentCheck = page.locator('text=Imposte stimate').or(page.locator('text=Nessun titolo')).or(page.locator('text=Imposta di bollo'));
    await expect(contentCheck.first()).toBeVisible();

    // 4. Se presente il selettore di regime (es. Broker estero / Broker italiano), testiamo il cambio
    const foreignBrokerTab = page.getByRole('tab', { name: 'Broker estero' });
    if (await foreignBrokerTab.isVisible()) {
      await foreignBrokerTab.click();
      await expect(foreignBrokerTab).toHaveAttribute('aria-selected', 'true');
    }
  });
});
