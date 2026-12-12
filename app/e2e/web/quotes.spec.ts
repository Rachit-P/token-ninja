import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('token-ninja', { exact: true })).toBeVisible();
});

test('quotes tokens for a currency amount', async ({ page }) => {
  await page.getByTestId('currency-USD').click();
  await page.getByTestId('purchase-amount').fill('25');
  await expect(page.getByTestId('purchase-result')).toHaveText(
    '25 USD = 2500 tokens (1 USD = 100 tokens)',
  );

  await page.getByTestId('currency-INR').click();
  await expect(page.getByTestId('purchase-result')).toHaveText(
    '25 INR = 30 tokens (1 INR = 1.2 tokens)',
  );
});

test('the same tokens buy different amounts of compute at each vendor', async ({ page }) => {
  await page.getByTestId('vendor-gpu-cloud').click();
  await page.getByTestId('redeem-tokens').fill('500');
  await expect(page.getByTestId('redeem-result')).toHaveText('500 tokens = 2 GPU-hour');

  await page.getByTestId('vendor-render-farm').click();
  await expect(page.getByTestId('redeem-result')).toHaveText('500 tokens = 125 render-minute');
});

test('the theme follows the system until a theme is picked, and remembers it', async ({ page }) => {
  const background = () =>
    page.getByText('token-ninja', { exact: true }).evaluate((title) => {
      // The first ancestor with a solid background is the themed screen.
      for (let el: Element | null = title; el; el = el.parentElement) {
        const color = getComputedStyle(el).backgroundColor;
        if (color !== 'rgba(0, 0, 0, 0)') return color;
      }
      return '';
    });

  await page.emulateMedia({ colorScheme: 'light' });
  await expect.poll(background).toBe('rgb(244, 245, 247)');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(background).toBe('rgb(12, 17, 29)');

  await page.getByTestId('theme-light').click();
  await expect.poll(background).toBe('rgb(244, 245, 247)');

  await page.reload();
  await expect(page.getByText('token-ninja', { exact: true })).toBeVisible();
  await expect.poll(background).toBe('rgb(244, 245, 247)');

  await page.getByTestId('theme-system').click();
  await expect.poll(background).toBe('rgb(12, 17, 29)');
});
