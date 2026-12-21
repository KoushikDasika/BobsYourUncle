const { test, expect } = require('@playwright/test');

test('saves a note', async ({ page }) => {
  await page.goto('/notes');
  await page.getByRole('textbox').fill('tea');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('status')).toHaveText('Saved');
});
