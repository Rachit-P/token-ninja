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

test('a wallet keeps a balance and a history of buys and spends', async ({ page }) => {
  await page.getByTestId('wallet-create').click();
  await expect(page.getByTestId('wallet-balance')).toHaveText('0');
  await expect(page.getByTestId('history-empty')).toBeVisible();

  await page.getByTestId('currency-USD').click();
  await page.getByTestId('purchase-amount').fill('25');
  await page.getByTestId('purchase-submit').click();
  await expect(page.getByTestId('purchase-status')).toHaveText(
    'Added 2500 tokens. Balance: 2500 tokens.',
  );
  await expect(page.getByTestId('wallet-balance')).toHaveText('2500');
  await expect(page.getByTestId('purchase-amount')).toHaveValue('');

  await page.getByTestId('vendor-gpu-cloud').click();
  await page.getByTestId('redeem-tokens').fill('500');
  await page.getByTestId('redeem-submit').click();
  await expect(page.getByTestId('redeem-status')).toHaveText(
    'Spent 500 tokens on 2 GPU-hour. Balance: 2000 tokens.',
  );
  await expect(page.getByTestId('wallet-balance')).toHaveText('2000');

  // Can't spend more than the wallet holds.
  await page.getByTestId('redeem-tokens').fill('5000');
  await page.getByTestId('redeem-submit').click();
  await expect(page.getByTestId('redeem-status')).toHaveText('Not enough tokens in your wallet');
  await expect(page.getByTestId('wallet-balance')).toHaveText('2000');

  // Newest first, and the wallet is still there after a reload.
  const history = page.locator('[data-testid^="history-entry-"]');
  await expect(history).toHaveCount(2);
  await page.reload();
  await expect(page.getByTestId('wallet-balance')).toHaveText('2000');
  await expect(history).toHaveCount(2);
  await expect(history.nth(0)).toContainText('Spent 500 tokens on 2 GPU-hour at GPU Cloud');
  await expect(history.nth(1)).toContainText('Bought 2500 tokens with 25 USD');
});

test('quotes work without a wallet, and there is nothing to buy with', async ({ page }) => {
  await expect(page.getByTestId('wallet-create')).toBeVisible();
  await page.getByTestId('currency-USD').click();
  await page.getByTestId('purchase-amount').fill('25');
  await expect(page.getByTestId('purchase-result')).toContainText('2500 tokens');
  await expect(page.getByTestId('purchase-submit')).toHaveCount(0);
});
