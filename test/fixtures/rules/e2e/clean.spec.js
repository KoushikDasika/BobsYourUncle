// Browser: focus stays in the box while the server patches the page.
const { test, expect } = require('@playwright/test');

test('keeps focus while typing', async ({ page }) => {
  await page.goto('/notes');
  await page.getByRole('textbox').pressSequentially('hello');
  await expect(page.getByRole('textbox')).toBeFocused();
});
