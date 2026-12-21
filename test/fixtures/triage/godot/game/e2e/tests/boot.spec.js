const { test, expect } = require('@playwright/test')

test('boots', async ({ page }) => {
  await page.goto('/')
  await expect(page.locator('canvas')).toBeVisible()
})
