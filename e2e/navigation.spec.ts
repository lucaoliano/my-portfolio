import { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { loginViaEmulator } from './helpers/auth';

const DESTINATIONS = [
  { name: 'Analisi', url: '/analisi', rows: ['Salute del portafoglio', 'Simulatore PAC'] },
  { name: 'Fisco', url: '/fisco', rows: ['Zainetto fiscale', 'Bollo e IVAFE'] },
  { name: 'Altro', url: '/altro', rows: ['Integrazioni broker', 'Gestisci portafogli', 'Gestisci gruppi', 'Profilo', 'Impostazioni', 'Passa al tema', 'Esci'] },
  { name: 'Panoramica', url: '/', rows: [] },
];

const nav = (page: Page) => page.getByRole('tablist', { name: 'Sezioni' });

for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
  test(`le quattro destinazioni a ${viewport.width} px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await loginViaEmulator(page);
    await expect(nav(page).getByRole('tab')).toHaveCount(4);

    for (const destination of DESTINATIONS) {
      const tab = nav(page).getByRole('tab', { name: destination.name });
      await tab.click();
      await expect(page).toHaveURL(destination.url);
      await expect(tab).toHaveAttribute('aria-selected', 'true');
      await expect(nav(page).locator('[aria-selected="true"]')).toHaveCount(1);
      const box = (await tab.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
      for (const row of destination.rows) {
        await expect(page.getByRole('button', { name: new RegExp(row) })).toBeVisible();
      }
    }

    const bar = (await nav(page).boundingBox())!;
    if (viewport.width >= 1024) {
      // Colonna a sinistra, alta quanto la finestra
      expect(bar.x).toBe(0);
      expect(bar.height).toBe(viewport.height);
      expect(bar.width).toBeLessThan(300);
    } else {
      expect(bar.width).toBe(viewport.width);
      expect(bar.y + bar.height).toBe(viewport.height);
    }

    // Da tastiera
    await nav(page).getByRole('tab', { name: 'Fisco' }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL('/fisco');
  });
}

test('ridimensionando la finestra la scelta fatta resta', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaEmulator(page);
  await nav(page).getByRole('tab', { name: 'Altro' }).click();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page).toHaveURL('/altro');
  await expect(nav(page).getByRole('tab', { name: 'Altro' })).toHaveAttribute('aria-selected', 'true');
});

test('una pagina aperta direttamente dal suo indirizzo torna indietro alla panoramica', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaEmulator(page);
  for (const [url, heading] of [['/tax-report', 'Zainetto fiscale'], ['/settings', 'Impostazioni'], ['/integrations/scalable', 'Scalable Capital']]) {
    await page.goto(url);
    await expect(page.getByRole('heading', { name: heading })).toBeVisible({ timeout: 15000 });
    await expect(nav(page)).not.toBeVisible();
    await page.getByRole('button', { name: 'Torna indietro' }).click();
    await expect(page).toHaveURL('/');
    await expect(nav(page)).toBeVisible();
  }
});

test('dalla destinazione si apre il dettaglio e si torna alla destinazione', async ({ page }) => {
  await loginViaEmulator(page);
  await nav(page).getByRole('tab', { name: 'Fisco' }).click();
  await page.getByRole('button', { name: /Bollo e IVAFE/ }).click();
  await expect(page).toHaveURL('/wealth-tax');
  await page.getByRole('button', { name: 'Torna indietro' }).click();
  await expect(page).toHaveURL('/fisco');
});

test('chi non ha fatto l\'accesso non vede la barra', async ({ page }) => {
  for (const url of ['/', '/analisi', '/altro']) {
    await page.goto(url);
    await expect(page).toHaveURL('/login', { timeout: 20000 });
    await expect(page.getByRole('button', { name: 'Accedi con Google' })).toBeVisible();
    await expect(page.getByRole('tablist', { name: 'Sezioni' })).toHaveCount(0);
  }
});
