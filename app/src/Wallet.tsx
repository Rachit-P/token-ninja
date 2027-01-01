import { useCallback, useState } from 'react';
import { ActivityIndicator, Linking, StyleSheet, Text, View } from 'react-native';

import { Account, api, ApiError, EntryKind, LedgerEntry, PostedEntry, Vendor } from './api/client';
import { AmountInput, Button, Card, Chips } from './components/ui';
import { isPositiveAmount, sanitizeAmount, trimDecimal } from './format';
import { Colors, useTheme, useThemedStyles } from './theme';
import { useFilteredHistory } from './useFilteredHistory';
import { useWallet } from './walletContext';
import { isLowBalance } from './walletState';

/** The wallet's balance, or a button to create one. */
export function WalletCard() {
  const { state, creating, createError, create, reload } = useWallet();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();

  return (
    <Card title="Your wallet">
      {state.status === 'loading' && <ActivityIndicator color={colors.text} />}
      {state.status === 'none' && (
        <>
          <Text style={styles.muted}>
            Create a wallet to keep the tokens you buy and spend them on compute.
          </Text>
          <Button
            testID="wallet-create"
            label={creating ? 'Creating…' : 'Create wallet'}
            disabled={creating}
            onPress={create}
          />
          {createError && (
            <Text testID="wallet-error" style={styles.error}>
              {createError}
            </Text>
          )}
        </>
      )}
      {state.status === 'error' && (
        <>
          <Text testID="wallet-error" style={styles.error}>
            {state.error}
          </Text>
          <Button testID="wallet-retry" label="Try again" onPress={reload} />
        </>
      )}
      {state.status === 'ready' && (
        <>
          <View style={styles.balanceRow}>
            <Text testID="wallet-balance" style={styles.balance}>
              {trimDecimal(state.account.balance)}
            </Text>
            <Text style={styles.muted}>tokens</Text>
          </View>
          <LowBalanceAlert account={state.account} />
        </>
      )}
    </Card>
  );
}

/** The low-balance alert: a warning when the balance is below it, and a way to change it. */
function LowBalanceAlert({ account }: { account: Account }) {
  const { setAlert } = useWallet();
  const styles = useThemedStyles(makeStyles);
  // The amount being typed, or undefined when the form is closed.
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const alert = account.low_balance_alert;

  const save = (tokens: string | null) => {
    setSaving(true);
    setError(undefined);
    setAlert(tokens)
      .then(() => setDraft(undefined))
      .catch((e) => setError(e instanceof ApiError ? e.message : String(e)))
      .finally(() => setSaving(false));
  };

  if (draft === undefined) {
    const label = alert === null ? 'Set low-balance alert' : 'Change alert';
    return (
      <>
        {alert !== null && (
          <Text testID="wallet-alert" style={isLowBalance(account) ? styles.error : styles.muted}>
            {isLowBalance(account)
              ? `Running low: below your alert of ${trimDecimal(alert)} tokens.`
              : `Alert below ${trimDecimal(alert)} tokens.`}
          </Text>
        )}
        <Button
          secondary
          testID="wallet-alert-edit"
          label={label}
          onPress={() => setDraft(alert === null ? '' : trimDecimal(alert))}
        />
      </>
    );
  }
  return (
    <>
      <Text style={styles.muted}>Warn me when my balance is below</Text>
      <AmountInput
        testID="wallet-alert-amount"
        value={draft}
        onChangeText={(text) => setDraft(sanitizeAmount(text))}
        placeholder="Tokens, e.g. 500"
      />
      <View style={styles.buttonRow}>
        <Button
          testID="wallet-alert-save"
          label={saving ? 'Saving…' : 'Save alert'}
          disabled={saving || !isPositiveAmount(draft)}
          onPress={() => save(draft)}
        />
        {alert !== null && (
          <Button
            secondary
            testID="wallet-alert-off"
            label="Turn off"
            disabled={saving}
            onPress={() => save(null)}
          />
        )}
        <Button
          secondary
          testID="wallet-alert-cancel"
          label="Cancel"
          disabled={saving}
          onPress={() => {
            setDraft(undefined);
            setError(undefined);
          }}
        />
      </View>
      {error && (
        <Text testID="wallet-alert-error" style={styles.error}>
          {error}
        </Text>
      )}
    </>
  );
}

/** Describes one ledger entry in words, e.g. "Spent 500 tokens on 2 GPU-hour at GPU Cloud". */
export function describeEntry(entry: LedgerEntry, vendors: Map<string, Vendor>): string {
  const tokens = trimDecimal(entry.tokens.replace(/^-/, ''));
  if (entry.kind === 'purchase') {
    const paid = entry.amount ? ` with ${trimDecimal(entry.amount)} ${entry.currency}` : '';
    return `Bought ${tokens} tokens${paid}${entry.plan_id ? ' (SIP)' : ''}`;
  }
  const vendor = entry.vendor_id ? vendors.get(entry.vendor_id) : undefined;
  const units = entry.units ? ` on ${trimDecimal(entry.units)} ${vendor?.unit ?? 'units'}` : '';
  const where = vendor ? ` at ${vendor.name}` : entry.vendor_id ? ` at ${entry.vendor_id}` : '';
  return `Spent ${tokens} tokens${units}${where}${entry.plan_id ? ' (SWP)' : ''}`;
}

function formatWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

type HistoryFilter = 'all' | EntryKind;

const HISTORY_FILTERS: { value: HistoryFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'purchase', label: 'Bought' },
  { value: 'redemption', label: 'Spent' },
];

/** The wallet's transactions, newest first, a page at a time: all, or only bought or spent. */
export function HistoryCard({ vendors }: { vendors: Vendor[] }) {
  const { state, loadingMore, loadMoreError, loadMore } = useWallet();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const [exportError, setExportError] = useState<string>();
  const [filter, setFilter] = useState<HistoryFilter>('all');
  const ready = state.status === 'ready' ? state : undefined;
  const filtered = useFilteredHistory(
    ready?.account.id,
    filter === 'all' ? undefined : filter,
    ready?.balanceAsOf,
  );
  if (state.status !== 'ready') return null;
  // `entries` is undefined while the first page of a filter loads.
  const shown =
    filter === 'all'
      ? {
          entries: state.entries,
          hasMore: state.nextBeforeId !== undefined,
          error: loadMoreError,
          loadingMore,
          loadMore,
          retry: undefined,
        }
      : filtered;
  const exportCsv = () => {
    setExportError(undefined);
    // The API sends the file as an attachment, so the browser downloads it (Safari on iPhone).
    Linking.openURL(api.ledgerCsvUrl(state.account.id)).catch(() =>
      setExportError("Couldn't open the download."),
    );
  };
  const byId = new Map(vendors.map((v) => [v.id, v]));

  return (
    <Card title="History">
      {state.entries.length === 0 && (
        <Text testID="history-empty" style={styles.muted}>
          No transactions yet.
        </Text>
      )}
      {state.entries.length > 0 && (
        <Chips
          options={HISTORY_FILTERS}
          selected={filter}
          onSelect={setFilter}
          testIDPrefix="history-filter"
        />
      )}
      {!shown.entries && !shown.error && <ActivityIndicator color={colors.text} />}
      {state.entries.length > 0 && shown.entries?.length === 0 && (
        <Text testID="history-filter-empty" style={styles.muted}>
          {filter === 'purchase' ? 'Nothing bought yet.' : 'Nothing spent yet.'}
        </Text>
      )}
      {shown.entries?.map((entry) => {
        const incoming = entry.kind === 'purchase';
        return (
          <View key={entry.id} testID={`history-entry-${entry.id}`} style={styles.entry}>
            <View style={styles.entryText}>
              <Text style={styles.text}>{describeEntry(entry, byId)}</Text>
              <Text style={styles.small}>{formatWhen(entry.created_at)}</Text>
            </View>
            <Text style={[styles.delta, incoming ? styles.credit : styles.text]}>
              {incoming ? '+' : '−'}
              {trimDecimal(entry.tokens.replace(/^-/, ''))}
            </Text>
          </View>
        );
      })}
      {shown.hasMore && (
        <Button
          testID="history-more"
          label={shown.loadingMore ? 'Loading…' : 'Show older'}
          disabled={shown.loadingMore}
          onPress={shown.loadMore}
        />
      )}
      {shown.error && (
        <Text testID="history-error" style={styles.error}>
          {shown.error}
        </Text>
      )}
      {shown.error && !shown.entries && shown.retry && (
        <Button testID="history-retry" label="Try again" onPress={shown.retry} />
      )}
      {state.entries.length > 0 && (
        <Button testID="history-export" label="Download CSV" secondary onPress={exportCsv} />
      )}
      {exportError && <Text style={styles.error}>{exportError}</Text>}
    </Card>
  );
}

const makeStyles = (c: Colors) =>
  StyleSheet.create({
    text: { color: c.text },
    muted: { color: c.mutedText },
    small: { fontSize: 12, color: c.mutedText },
    error: { color: c.error },
    buttonRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
    balanceRow: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
    balance: { fontSize: 36, fontWeight: '700', color: c.text, fontVariant: ['tabular-nums'] },
    entry: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingVertical: 8,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: c.border,
    },
    entryText: { flex: 1, gap: 2 },
    delta: { fontSize: 16, fontWeight: '600', fontVariant: ['tabular-nums'] },
    credit: { color: c.success },
    successText: { color: c.success, fontWeight: '500' },
  });

type PostStatus = { ok: boolean; text: string };

/**
 * Sends one buy or spend to the wallet and keeps its outcome for display. The outcome stays until
 * `clear` is called, e.g. when the user changes the inputs.
 */
export function usePost() {
  const [submitting, setSubmitting] = useState(false);
  const [status, setStatus] = useState<PostStatus>();
  const clear = useCallback(() => setStatus(undefined), []);
  const run = useCallback(
    (send: () => Promise<PostedEntry>, describe: (posted: PostedEntry) => string) => {
      setSubmitting(true);
      setStatus(undefined);
      send()
        .then((posted) =>
          setStatus({
            ok: true,
            text: `${describe(posted)}. Balance: ${trimDecimal(posted.balance)} tokens.`,
          }),
        )
        .catch((e) => setStatus({ ok: false, text: e instanceof ApiError ? e.message : String(e) }))
        .finally(() => setSubmitting(false));
    },
    [],
  );
  return { submitting, status, clear, run };
}

/** The outcome of the last buy or spend. */
export function PostResult({ status, testID }: { status?: PostStatus; testID: string }) {
  const styles = useThemedStyles(makeStyles);
  if (!status) return null;
  return (
    <Text testID={testID} style={status.ok ? styles.successText : styles.error}>
      {status.text}
    </Text>
  );
}
