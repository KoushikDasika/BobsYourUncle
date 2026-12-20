// Browser: the toast animates in after the save round-trip.
const { test, expect } = require('@playwright/test');

test('shows the toast', async ({ page }) => {
  const text = `note ${Math.random()}`;
  await page.goto('/notes');
  await page.getByRole('textbox').fill(text);
  await page.getByRole('button', { name: 'Save' }).click();
  await page.waitForTimeout(500);
  await expect(page.getByRole('status')).toHaveText('Saved');
});
