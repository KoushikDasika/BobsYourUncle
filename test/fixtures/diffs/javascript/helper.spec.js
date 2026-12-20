const { test, expect } = require('@playwright/test');

async function expectTotals(page, total, count) {
  await expect(page.getByTestId('total')).toHaveText(total);
  await expect(page.getByRole('listitem')).toHaveCount(count);
}

test.describe('cart', () => {
  test('totals the items', async ({ page }) => {
    await page.goto('/cart?items=tea:3,cake:4');
    await expectTotals(page, '7', 2);
  });

  test('rejects a negative quantity', async ({ page }) => {
    await page.goto('/cart?items=tea:-1');
    await expect(page.getByRole('alert')).toHaveText(
      'Quantity must be positive',
    );
  });
});
