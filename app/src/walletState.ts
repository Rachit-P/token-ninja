/**
 * Pure state transitions for the wallet, kept apart from React so they can be unit tested with
 * `node --test` (see tests/). Only type imports here: Node runs this file by stripping types.
 */
import type { Account, LedgerEntry, LedgerPage, PostedEntry } from './api/client';

export type ReadyWallet = {
  status: 'ready';
  account: Account;
  /** Newest first. */
  entries: LedgerEntry[];
  /** Pass to the ledger to load older entries; undefined when there are none. */
  nextBeforeId: number | undefined;
  /**
   * The newest ledger entry id that `account.balance` already includes. Ledger ids only grow, so
   * a response about an older entry must not overwrite a newer balance: with a buy and a spend in
   * flight together, whichever answer arrives last would otherwise win.
   */
  balanceAsOf: number;
  /**
   * The newest id up to which `entries` is the complete ledger, as last fetched. Entries this
   * device posted since then sit above it, possibly with someone else's (the scheduler's) between.
   */
  syncedTo: number;
};

function newestId(entries: LedgerEntry[]): number {
  return entries.reduce((max, e) => Math.max(max, e.id), 0);
}

function byNewest(a: LedgerEntry, b: LedgerEntry): number {
  return b.id - a.id;
}

/** A wallet that was just loaded from the account and the first page of its ledger. */
export function loadedWallet(account: Account, page: LedgerPage): ReadyWallet {
  return {
    status: 'ready',
    account,
    entries: page.entries,
    nextBeforeId: page.next_before_id ?? undefined,
    balanceAsOf: newestId(page.entries),
    syncedTo: newestId(page.entries),
  };
}

/** Adds a buy or spend the user just made, and its balance if it is the newest we know of. */
export function applyPosted(wallet: ReadyWallet, posted: PostedEntry): ReadyWallet {
  const { balance, ...entry } = posted;
  // A replayed request returns an entry we may already show.
  const known = wallet.entries.some((e) => e.id === entry.id);
  const entries = known ? wallet.entries : [...wallet.entries, entry].sort(byNewest);
  const newer = entry.id > wallet.balanceAsOf;
  return {
    ...wallet,
    entries,
    account: newer ? { ...wallet.account, balance } : wallet.account,
    balanceAsOf: Math.max(wallet.balanceAsOf, entry.id),
  };
}

/**
 * Merges a fresh account and first ledger page into what is shown, e.g. after the scheduler made a
 * plan's run while the app was open. Older pages the user already loaded are kept when the fresh
 * page reaches them; if more entries arrived than one page holds, the list starts over from the
 * fresh page so there is never a silent gap in the history.
 */
export function refreshedWallet(
  wallet: ReadyWallet,
  account: Account,
  page: LedgerPage,
): ReadyWallet {
  const fresh = loadedWallet(account, page);
  if (fresh.account.id !== wallet.account.id) return fresh;
  const oldestFresh = page.entries.length ? page.entries[page.entries.length - 1].id : 0;
  const gapless = page.next_before_id == null || oldestFresh <= wallet.syncedTo;
  // Entries posted from this device after the fetch started are newer than anything in it.
  const postedSince = wallet.entries.filter((e) => e.id > fresh.syncedTo);
  const freshIds = new Set(page.entries.map((e) => e.id));
  const kept = gapless
    ? wallet.entries.filter((e) => !freshIds.has(e.id))
    : postedSince.filter((e) => !freshIds.has(e.id));
  const walletOldest = wallet.entries.length ? wallet.entries[wallet.entries.length - 1].id : 0;
  const walletDeeper = gapless && wallet.entries.length > 0 && walletOldest < oldestFresh;
  // Keep a balance that already includes an entry newer than this fetch.
  const staleFetch = wallet.balanceAsOf > fresh.balanceAsOf;
  return {
    ...fresh,
    account: staleFetch ? { ...fresh.account, balance: wallet.account.balance } : fresh.account,
    balanceAsOf: Math.max(fresh.balanceAsOf, wallet.balanceAsOf),
    entries: [...page.entries, ...kept].sort(byNewest),
    nextBeforeId: walletDeeper ? wallet.nextBeforeId : fresh.nextBeforeId,
  };
}

/** True when the balance is below the wallet's low-balance alert. */
export function isLowBalance(account: Account): boolean {
  return (
    account.low_balance_alert !== null && Number(account.balance) < Number(account.low_balance_alert)
  );
}

/** A decimal string as a whole number of 1e-8 tokens, the finest amount the app accepts. */
function toUnits(value: string): bigint {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole || '0') * 100_000_000n + BigInt(fraction.padEnd(8, '0').slice(0, 8));
}

/**
 * How many more tokens the wallet needs to spend `tokens`, or undefined when it holds enough.
 * Exact, unlike subtracting floats, where 0.3 - 0.1 is 0.19999999999999998.
 */
export function shortfall(balance: string, tokens: string): string | undefined {
  const missing = toUnits(tokens) - toUnits(balance);
  if (missing <= 0n) return undefined;
  const fraction = (missing % 100_000_000n).toString().padStart(8, '0').replace(/0+$/, '');
  return `${missing / 100_000_000n}${fraction && `.${fraction}`}`;
}

/** Shows a changed low-balance alert. The balance stays: a buy or spend may have updated it since. */
export function withAlert(wallet: ReadyWallet, alert: string | null): ReadyWallet {
  return { ...wallet, account: { ...wallet.account, low_balance_alert: alert } };
}

/** Appends an older page of history. */
export function appendedPage(wallet: ReadyWallet, page: LedgerPage): ReadyWallet {
  const known = new Set(wallet.entries.map((e) => e.id));
  return {
    ...wallet,
    entries: [...wallet.entries, ...page.entries.filter((e) => !known.has(e.id))],
    nextBeforeId: page.next_before_id ?? undefined,
  };
}
