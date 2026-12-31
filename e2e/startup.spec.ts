import { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { loginViaEmulator } from './helpers/auth';

// Su iPhone Firebase scarica il componente per l'accesso con Google prima di dire chi è l'utente
test.use({
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
});

const trackGoogleSignInRequests = (page: Page): string[] => {
  const urls: string[] = [];
  page.on('request', request => {
    if (/apis\.google\.com|\/auth\/iframe/.test(request.url())) urls.push(request.url());
  });
  return urls;
};

test('con accesso già fatto apre senza aspettare il componente di Google', async ({ page }) => {
  const requests = trackGoogleSignInRequests(page);

  // Al login invece deve essere pronto prima del tocco
  await page.goto('/login');
  await expect.poll(() => requests.length, { timeout: 20000 }).toBeGreaterThan(0);
  await loginViaEmulator(page);

  requests.length = 0;
  await page.reload();
  await expect(page.getByRole('tab', { name: 'Panoramica' }).or(page.getByRole('link', { name: 'Panoramica' })).first()).toBeVisible({ timeout: 20000 });
  expect(requests).toEqual([]);
});
