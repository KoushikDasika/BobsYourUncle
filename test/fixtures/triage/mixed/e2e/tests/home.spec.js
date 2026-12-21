const { test, expect } = require('@playwright/test')

test('shows the cart', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Cart' })).toBeVisible()
})

test('adds an item', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Add' }).click()
  await expect(page.getByTestId('count')).toHaveText('1')
})
