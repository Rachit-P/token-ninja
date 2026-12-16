// Unit tests for the wallet's state transitions. Run with `npm test` (node --test).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Account, LedgerEntry, PostedEntry } from '../src/api/client';
import {
  appendedPage,
  applyPosted,
  loadedWallet,
  refreshedWallet,
} from '../src/walletState.ts';

const account: Account = { id: 'a1', name: 'My wallet', created_at: '2026-12-16T00:00:00Z', balance: '0.00' };

function entry(id: number, tokens = '100.00'): LedgerEntry {
  return {
    id,
    kind: tokens.startsWith('-') ? 'redemption' : 'purchase',
    tokens,
    tokens_per_unit: '100',
    currency: 'USD',
    amount: '1',
    vendor_id: null,
    units: null,
    plan_id: null,
    created_at: '2026-12-16T00:00:00Z',
  } as LedgerEntry;
}

function posted(id: number, balance: string): PostedEntry {
  return { ...entry(id), balance } as PostedEntry;
}

const ids = (entries: LedgerEntry[]) => entries.map((e) => e.id);

test('a slower, older answer does not overwrite a newer balance', () => {
  // A buy (entry 2) and a spend (entry 3) were sent together; the spend answered first.
  let w = loadedWallet({ ...account, balance: '100.00' }, { entries: [entry(1)], next_before_id: null });
  w = applyPosted(w, posted(3, '150.00'));
  w = applyPosted(w, posted(2, '200.00'));
  assert.equal(w.account.balance, '150.00');
  assert.deepEqual(ids(w.entries), [3, 2, 1]);
});

test('a replayed post is not shown twice', () => {
  let w = loadedWallet(account, { entries: [], next_before_id: null });
  w = applyPosted(w, posted(1, '100.00'));
  w = applyPosted(w, posted(1, '100.00'));
  assert.deepEqual(ids(w.entries), [1]);
});

test('a refresh shows a scheduled run and keeps older pages the user loaded', () => {
  let w = loadedWallet(account, { entries: [entry(5), entry(4)], next_before_id: 4 });
  w = appendedPage(w, { entries: [entry(3), entry(2)], next_before_id: 2 });
  // The scheduler posted entry 6 while the app was open.
  w = refreshedWallet(w, { ...account, balance: '600.00' }, { entries: [entry(6), entry(5)], next_before_id: 5 });
  assert.deepEqual(ids(w.entries), [6, 5, 4, 3, 2]);
  assert.equal(w.nextBeforeId, 2);
  assert.equal(w.account.balance, '600.00');
});

test('a refresh with more new entries than a page starts the list over instead of leaving a gap', () => {
  let w = loadedWallet(account, { entries: [entry(2), entry(1)], next_before_id: null });
  w = refreshedWallet(w, account, { entries: [entry(9), entry(8)], next_before_id: 8 });
  assert.deepEqual(ids(w.entries), [9, 8]);
  assert.equal(w.nextBeforeId, 8);
});

test('a refresh that started before a post keeps the post and its balance', () => {
  let w = loadedWallet(account, { entries: [entry(1)], next_before_id: null });
  w = applyPosted(w, posted(2, '200.00'));
  w = refreshedWallet(w, { ...account, balance: '100.00' }, { entries: [entry(1)], next_before_id: null });
  assert.deepEqual(ids(w.entries), [2, 1]);
  assert.equal(w.account.balance, '200.00');
});

test('a refresh fills in a scheduled run between two of this device\'s posts', () => {
  let w = loadedWallet(account, { entries: [entry(1)], next_before_id: null });
  w = applyPosted(w, posted(3, '300.00')); // entry 2 was the scheduler's
  w = refreshedWallet(w, { ...account, balance: '300.00' }, { entries: [entry(3), entry(2), entry(1)], next_before_id: null });
  assert.deepEqual(ids(w.entries), [3, 2, 1]);
});
