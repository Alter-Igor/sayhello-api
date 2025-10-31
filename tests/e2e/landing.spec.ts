import { test, expect } from '@playwright/test';

test.describe('Landing Page (MD3)', () => {
  test('loads and shows docs/monitor links and live status', async ({ page }) => {
    await page.goto('/');

    await expect(page).toHaveTitle(/SayHello Service/);
    await expect(page.getByRole('heading', { name: 'SayHello Service' })).toBeVisible();

    const docsLink = page.getByRole('link', { name: /API Docs/i });
    const monitorLink = page.getByRole('link', { name: /Monitoring/i });
    await expect(docsLink).toHaveAttribute('href', '/docs');
    await expect(monitorLink).toHaveAttribute('href', '/monitor.html');

    const health = page.locator('#health');
    await expect(health).toBeVisible();
    await expect(health).not.toHaveText(/loading/i, { timeout: 5000 });

    await expect(page.locator('#uptime')).toBeVisible();
    await expect(page.locator('#mem')).toBeVisible();
    await expect(page.locator('#rps')).toBeVisible();
  });
});

