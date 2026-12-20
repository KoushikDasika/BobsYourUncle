const { test, expect } = require('@playwright/test');

test.describe('cart', () => {
  test('totals the items', async ({ page }) => {
    await page.goto('/cart?items=tea:3,cake:4');
    await expect(page.getByTestId('total')).toHaveText('7');
  });

  test('counts the items', async ({ page }) => {
    await page.goto('/cart?items=tea:3,cake:4');
    await expect(page.getByRole('listitem')).toHaveCount(2);
  });

  test('rejects a negative quantity', async ({ page }) => {
    await page.goto('/cart?items=tea:-1');
    await expect(page.getByRole('alert')).toHaveText(
      'Quantity must be positive',
    );
  });
});
