import { type Download, expect, test } from '@playwright/test';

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
  await expect(page.getByTestId('history-export')).toHaveCount(0);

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

  // The history downloads as a CSV, oldest first, with the balance after each entry. It opens in
  // a new tab; browsers differ on whether the download is reported on that tab or on this page.
  const downloading = new Promise<Download>((resolve) => {
    page.once('download', resolve);
    page.context().once('page', (tab) => tab.once('download', resolve));
  });
  await page.getByTestId('history-export').click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('token-ninja-history.csv');
  const csv = await (await page.request.get(download.url())).text();
  const rows = csv.trim().split('\r\n');
  expect(rows).toHaveLength(3);
  expect(rows[1]).toContain(',purchase,2500.00,2500.00,');
  expect(rows[2]).toContain(',redemption,-500.00,2000.00,');
});

test('the history can show only what was bought or only what was spent', async ({ page }) => {
  await page.getByTestId('wallet-create').click();
  await expect(page.getByTestId('history-empty')).toBeVisible();
  await expect(page.getByTestId('history-filter-all')).toHaveCount(0);

  await page.getByTestId('currency-USD').click();
  await page.getByTestId('purchase-amount').fill('25');
  await page.getByTestId('purchase-submit').click();
  await expect(page.getByTestId('wallet-balance')).toHaveText('2500');

  const history = page.locator('[data-testid^="history-entry-"]');
  await page.getByTestId('history-filter-redemption').click();
  await expect(page.getByTestId('history-filter-empty')).toHaveText('Nothing spent yet.');
  await expect(history).toHaveCount(0);

  // A spend made while the filter is on shows up in it.
  await page.getByTestId('vendor-gpu-cloud').click();
  await page.getByTestId('redeem-tokens').fill('500');
  await page.getByTestId('redeem-submit').click();
  await expect(history).toHaveCount(1);
  await expect(history).toContainText('Spent 500 tokens on 2 GPU-hour at GPU Cloud');

  await page.getByTestId('history-filter-purchase').click();
  await expect(history).toHaveCount(1);
  await expect(history).toContainText('Bought 2500 tokens with 25 USD');

  await page.getByTestId('history-filter-all').click();
  await expect(history).toHaveCount(2);

  // 21 older spends: the filter pages through spends alone, 20 at a time.
  const accountId = await page.evaluate(() => localStorage.getItem('token-ninja.account'));
  for (let i = 0; i < 21; i++) {
    const res = await page.request.post(
      `http://localhost:8000/v1/accounts/${accountId}/redemptions`,
      { data: { vendor_id: 'gpu-cloud', tokens: '10' } },
    );
    expect(res.status()).toBe(201);
  }
  await page.reload();
  await page.getByTestId('history-filter-redemption').click();
  await expect(history).toHaveCount(20);
  await page.getByTestId('history-more').click();
  await expect(history).toHaveCount(22);
  await expect(page.getByTestId('history-more')).toHaveCount(0);
});

test('spending is grouped by vendor and follows each spend', async ({ page }) => {
  await page.getByTestId('wallet-create').click();
  await expect(page.getByTestId('spending-empty')).toHaveText(
    'Nothing spent in the last 30 days.',
  );

  // Buying is not spending.
  await page.getByTestId('currency-USD').click();
  await page.getByTestId('purchase-amount').fill('50');
  await page.getByTestId('purchase-submit').click();
  await expect(page.getByTestId('wallet-balance')).toHaveText('5000');
  await expect(page.getByTestId('spending-empty')).toBeVisible();

  await page.getByTestId('vendor-render-farm').click();
  await page.getByTestId('redeem-tokens').fill('500');
  await page.getByTestId('redeem-submit').click();
  await expect(page.getByTestId('spending-render-farm')).toContainText('500 (100%)');

  await page.getByTestId('vendor-gpu-cloud').click();
  await page.getByTestId('redeem-tokens').fill('1500');
  await page.getByTestId('redeem-submit').click();
  await expect(page.getByTestId('spending-total')).toHaveText(
    '2,000 tokens spent in the last 30 days',
  );
  await expect(page.getByTestId('spending-gpu-cloud')).toContainText('1,500 (75%)');
  await expect(page.getByTestId('spending-gpu-cloud')).toContainText('6 GPU-hour in 1 spend');
  await expect(page.getByTestId('spending-render-farm')).toContainText('500 (25%)');

  await page.getByTestId('spending-days-7').click();
  await expect(page.getByTestId('spending-total')).toHaveText(
    '2,000 tokens spent in the last 7 days',
  );
});

test('quotes work without a wallet, and there is nothing to buy with', async ({ page }) => {
  await expect(page.getByTestId('wallet-create')).toBeVisible();
  await page.getByTestId('currency-USD').click();
  await page.getByTestId('purchase-amount').fill('25');
  await expect(page.getByTestId('purchase-result')).toContainText('2500 tokens');
  await expect(page.getByTestId('purchase-submit')).toHaveCount(0);
});

test('a recurring plan can be created, paused, resumed and cancelled', async ({ page }) => {
  await page.getByTestId('wallet-create').click();
  await expect(page.getByTestId('plans-empty')).toBeVisible();

  // An SWP previews the compute each run buys.
  await page.getByTestId('plan-kind-swp').click();
  await page.getByTestId('plan-vendor-render-farm').click();
  await page.getByTestId('plan-amount').fill('20');
  await expect(page.getByTestId('plan-preview')).toHaveText('About 5 render-minute every week');

  // A weekly SIP of 10 USD.
  await page.getByTestId('plan-kind-sip').click();
  await page.getByTestId('plan-currency-USD').click();
  await page.getByTestId('plan-amount').fill('10');
  await expect(page.getByTestId('plan-preview')).toHaveText('About 1000 tokens every week');
  await page.getByTestId('plan-create').click();
  await expect(page.getByTestId('plan-status')).toHaveText('Plan created. Its first run is now.');
  await expect(page.getByTestId('plans-empty')).toHaveCount(0);

  // .first(): the plan dashboard below names the plan too.
  await expect(page.getByText('Buy 10 USD of tokens every week').first()).toBeVisible();
  const next = page.locator('[data-testid^="plan-next-"]');
  await expect(next).toContainText('Next run');

  await page.locator('[data-testid^="plan-pause-"]').click();
  await expect(next).toHaveText(/^Paused since /);
  await page.reload();
  await expect(next).toHaveText(/^Paused since /);
  await page.locator('[data-testid^="plan-resume-"]').click();
  await expect(next).toContainText('Next run');

  // Changing the amount keeps the plan and its schedule. A refused amount keeps the form open.
  const schedule = await next.innerText();
  await page.locator('[data-testid^="plan-edit-"]').click();
  await expect(page.getByTestId('plan-edit-amount')).toHaveValue('10');
  await page.getByTestId('plan-edit-amount').fill('0.00001');
  await page.getByTestId('plan-edit-save').click();
  await expect(page.getByTestId('plans-action-error')).toHaveText(
    'Amount is too small to buy any tokens',
  );
  await page.getByTestId('plan-edit-amount').fill('15');
  await expect(page.getByTestId('plan-edit-preview')).toHaveText('About 1500 tokens every week');
  await page.getByTestId('plan-edit-save').click();
  await expect(page.getByText('Buy 15 USD of tokens every week').first()).toBeVisible();
  await expect(page.getByTestId('plan-edit-amount')).toHaveCount(0);
  await expect(page.getByTestId('plans-action-error')).toHaveCount(0);
  await expect(next).toHaveText(schedule);
  // Resuming skipped the first run, so four are left in the next 30 days.
  await expect(page.getByTestId('dashboard-projected')).toHaveText('6,000');

  // Skipping the next run asks first, then drops one run and leaves the rest of the schedule.
  await page.locator('[data-testid^="plan-skip-"]').click();
  await page.getByTestId('plan-skip-close').click();
  await expect(next).toHaveText(schedule);
  await page.locator('[data-testid^="plan-skip-"]').click();
  await page.getByTestId('plan-skip-confirm').click();
  await expect(page.getByTestId('plan-skip-confirm')).toHaveCount(0);
  await expect(next).toContainText('Next run');
  await expect(next).not.toHaveText(schedule);
  await expect(page.getByTestId('dashboard-projected')).toHaveText('4,500');

  await page.locator('[data-testid^="plan-cancel-"]').click();
  await expect(page.getByTestId('plans-empty')).toBeVisible();
});

test('the plan dashboard projects upcoming runs, skips and pauses', async ({ page }) => {
  await page.getByTestId('wallet-create').click();
  await expect(page.getByTestId('plans-empty')).toBeVisible();
  await expect(page.getByTestId('dashboard-upcoming-empty')).toHaveText(
    'No runs in the next 30 days.',
  );

  // A weekly SIP of 10 USD: 1000 tokens now (no scheduler runs in E2E, so it stays due) and
  // four more in the next 30 days.
  await page.getByTestId('plan-currency-USD').click();
  await page.getByTestId('plan-amount').fill('10');
  await page.getByTestId('plan-create').click();
  await expect(page.getByTestId('plan-status')).toHaveText('Plan created. Its first run is now.');
  await expect(page.getByTestId('dashboard-now')).toHaveText('0');
  await expect(page.getByTestId('dashboard-projected')).toHaveText('5,000');
  await expect(page.getByTestId('dashboard-in')).toHaveText('+5,000');
  await expect(page.getByTestId('dashboard-run-0')).toContainText('due now');
  await expect(page.getByTestId('dashboard-run-0')).toContainText('+1,000 tokens, then 1,000');
  await expect(page.getByTestId('dashboard-more')).toHaveCount(0);

  await page.getByTestId('dashboard-days-7').click();
  await expect(page.getByTestId('dashboard-projected')).toHaveText('2,000');
  await page.getByTestId('dashboard-days-30').click();

  // A daily SWP of 2000 tokens spends faster than the SIP buys, so some runs can't post.
  await page.getByTestId('plan-kind-swp').click();
  await page.getByTestId('plan-vendor-gpu-cloud').click();
  await page.getByTestId('plan-amount').fill('2000');
  await page.getByTestId('plan-create').click();
  await expect(page.getByTestId('dashboard-skip-warning')).toBeVisible();
  await expect(page.getByTestId('dashboard-more')).toHaveText(/^Show all \d+$/);
  await expect(page.getByText(/^Skipped: Not enough tokens at that point$/).first()).toBeVisible();

  // Pausing the SWP moves it to the paused list and the warning goes away.
  await page.locator('[data-testid^="plan-pause-"]').last().click();
  await expect(page.locator('[data-testid^="dashboard-paused-"]')).toContainText(
    'If resumed now, next run',
  );
  await expect(page.getByTestId('dashboard-skip-warning')).toHaveCount(0);
  await expect(page.getByTestId('dashboard-projected')).toHaveText('5,000');
});

test('a low-balance alert warns now, and says when plans will reach it', async ({ page }) => {
  await page.getByTestId('wallet-create').click();
  await page.getByTestId('currency-USD').click();
  await page.getByTestId('purchase-amount').fill('10');
  await page.getByTestId('purchase-submit').click();
  await expect(page.getByTestId('wallet-balance')).toHaveText('1000');

  await page.getByTestId('wallet-alert-edit').click();
  await page.getByTestId('wallet-alert-amount').fill('600');
  await page.getByTestId('wallet-alert-save').click();
  await expect(page.getByTestId('wallet-alert')).toHaveText('Alert below 600 tokens.');

  // A weekly SWP of 250 leaves 750, then 500: the dashboard warns before the wallet does.
  await expect(page.getByTestId('dashboard-low-balance')).toHaveCount(0);
  await page.getByTestId('plan-kind-swp').click();
  await page.getByTestId('plan-vendor-gpu-cloud').click();
  await page.getByTestId('plan-amount').fill('250');
  await page.getByTestId('plan-create').click();
  await expect(page.getByTestId('dashboard-low-balance')).toContainText(
    'Drops below your alert of 600 tokens on ',
  );
  await expect(page.getByTestId('wallet-alert')).toHaveText('Alert below 600 tokens.');

  // Spending below it warns in the wallet, also after a reload, until the alert is turned off.
  await page.getByTestId('vendor-gpu-cloud').click();
  await page.getByTestId('redeem-tokens').fill('500');
  await page.getByTestId('redeem-submit').click();
  const low = 'Running low: below your alert of 600 tokens.';
  await expect(page.getByTestId('wallet-alert')).toHaveText(low);
  await expect(page.getByTestId('dashboard-low-balance')).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId('wallet-alert')).toHaveText(low);
  await page.getByTestId('wallet-alert-edit').click();
  await page.getByTestId('wallet-alert-off').click();
  await expect(page.getByTestId('wallet-alert')).toHaveCount(0);
  await expect(page.getByTestId('wallet-alert-edit')).toHaveText('Set low-balance alert');
});

test('the whole balance can be spent in one tap, and a shortfall shows before spending', async ({
  page,
}) => {
  await page.getByTestId('vendor-gpu-cloud').click();
  await page.getByTestId('redeem-tokens').fill('500');
  await expect(page.getByTestId('redeem-result')).toHaveText('500 tokens = 2 GPU-hour');
  // Without a wallet there is no balance to use or to fall short of.
  await expect(page.getByTestId('redeem-all')).toHaveCount(0);
  await expect(page.getByTestId('redeem-shortfall')).toHaveCount(0);

  await page.getByTestId('wallet-create').click();
  await expect(page.getByTestId('redeem-shortfall')).toHaveText('You have 0 tokens, 500 short.');
  await expect(page.getByTestId('redeem-all')).toHaveCount(0);

  await page.getByTestId('currency-USD').click();
  await page.getByTestId('purchase-amount').fill('3.755');
  await page.getByTestId('purchase-submit').click();
  await expect(page.getByTestId('redeem-shortfall')).toHaveText(
    'You have 375.5 tokens, 124.5 short.',
  );

  await page.getByTestId('redeem-all').click();
  await expect(page.getByTestId('redeem-tokens')).toHaveValue('375.5');
  await expect(page.getByTestId('redeem-shortfall')).toHaveCount(0);
  await expect(page.getByTestId('redeem-result')).toHaveText('375.5 tokens = 1.502 GPU-hour');
  await page.getByTestId('redeem-submit').click();
  await expect(page.getByTestId('wallet-balance')).toHaveText('0');
  await expect(page.getByTestId('redeem-all')).toHaveCount(0);
});
