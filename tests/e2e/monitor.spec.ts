import { test, expect } from '@playwright/test';

test.describe('Monitoring Dashboard', () => {
  test('renders charts, insights, and request table updates', async ({ page, request, baseURL }) => {
    // Generate some traffic
    for (let i = 0; i < 5; i++) {
      await request.get(`${baseURL}/test?i=${i}`);
      await request.post(`${baseURL}/echo`, { data: { i } });
    }

    await page.goto('/monitor.html');

    // Canvas charts exist
    await expect(page.locator('#rpsChart')).toBeVisible();
    await expect(page.locator('#sysChart')).toBeVisible();

    // Insights section populates
    const insights = page.locator('#insights');
    await expect(insights).toBeVisible();
    await expect(insights).not.toHaveText(/Loading…/i, { timeout: 5000 });

    // Requests table shows recent items
    const rows = page.locator('#reqTable tbody tr');
    await page.waitForFunction(el => el.querySelectorAll('tbody tr').length > 0, await page.$('#reqTable'));

    // Ensure at least one of our routes appears in insights topRoutes
    await page.waitForTimeout(500); // allow refresh cycle
    const insightsText = await insights.textContent();
    expect(insightsText || '').toMatch(/GET \/test|POST \/echo/);
  });
});
