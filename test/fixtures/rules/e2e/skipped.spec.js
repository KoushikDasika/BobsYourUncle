// Browser: the draft banner only shows after a reload.
const { test, expect } = require('@playwright/test');

test.skip('keeps a draft across a reload', async ({ page }) => {
  await page.goto('/notes');
  await page.reload();
  await expect(page.getByRole('banner')).toHaveText('Draft');
});
