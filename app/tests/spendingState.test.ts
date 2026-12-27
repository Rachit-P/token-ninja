// Unit tests for the spending card's helpers. Run with `npm test` (node --test).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { formatTokens } from '../src/dashboardState.ts';
import { share, shareLabel, vendorLine } from '../src/spendingState.ts';

test('a share is the part of the total, and 0 when nothing was spent', () => {
  assert.equal(share('500.00', '2000.00'), 0.25);
  assert.equal(share('0.00', '0.00'), 0);
});

test('share labels never round a real spend to nothing or to everything', () => {
  assert.equal(shareLabel(0.254), '25%');
  assert.equal(shareLabel(0.004), '<1%');
  assert.equal(shareLabel(0.996), '>99%');
  assert.equal(shareLabel(1), '100%');
  assert.equal(shareLabel(0), '0%');
});

test('the vendor line says what the tokens bought', () => {
  const gpu = {
    vendor_id: 'gpu-cloud',
    name: 'GPU Cloud',
    unit: 'GPU-hour',
    tokens: '625.00',
    units: '2.50000000',
    count: 3,
  };
  assert.equal(vendorLine(gpu, formatTokens), '2.5 GPU-hour in 3 spends');
  assert.equal(vendorLine({ ...gpu, count: 1 }, formatTokens), '2.5 GPU-hour in 1 spend');
});
