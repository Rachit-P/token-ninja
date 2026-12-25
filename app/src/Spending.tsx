import { useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';

import { AbortedError, api, ApiError, Spending } from './api/client';
import { Button, Card, Chips } from './components/ui';
import { formatTokens } from './dashboardState';
import { DEFAULT_WINDOW, share, shareLabel, vendorLine, Window, WINDOWS } from './spendingState';
import { Colors, useTheme, useThemedStyles } from './theme';
import { useWallet } from './walletContext';

const WINDOW_OPTIONS = WINDOWS.map((d) => ({ value: String(d), label: `${d} days` }));

type Loaded = { spending: Spending; days: Window };

/** Where the wallet's tokens went: how much was spent at each vendor, by hand and by SWPs. */
export function SpendingCard() {
  const { state: wallet } = useWallet();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const accountId = wallet.status === 'ready' ? wallet.account.id : undefined;
  // Changes with every new ledger entry, whether made by hand or by a plan.
  const newestEntry = wallet.status === 'ready' ? wallet.balanceAsOf : undefined;
  const [days, setDays] = useState<Window>(DEFAULT_WINDOW);
  const [loaded, setLoaded] = useState<Loaded>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!accountId) return;
    const controller = new AbortController();
    setError(undefined);
    // Keep showing the last totals while the new ones load, so the card doesn't flicker.
    api
      .getSpending(accountId, days, controller.signal)
      .then((spending) => setLoaded({ spending, days }))
      .catch((e) => {
        if (e instanceof AbortedError || controller.signal.aborted) return;
        setError(e instanceof ApiError ? e.message : String(e));
      });
    return () => controller.abort();
  }, [accountId, days, newestEntry, attempt]);

  if (!accountId) return null;
  const s = loaded?.spending;

  return (
    <Card title="Where your tokens went">
      <Chips
        options={WINDOW_OPTIONS}
        selected={String(days)}
        onSelect={(value) => setDays(Number(value) as Window)}
        testIDPrefix="spending-days"
      />
      {!s && !error && <ActivityIndicator color={colors.text} />}
      {error && (
        <>
          <Text testID="spending-error" style={styles.error}>
            {error}
          </Text>
          <Button
            testID="spending-retry"
            label="Try again"
            onPress={() => setAttempt((n) => n + 1)}
          />
        </>
      )}
      {s && loaded && s.vendors.length === 0 && (
        <Text testID="spending-empty" style={styles.muted}>
          Nothing spent in the last {loaded.days} days.
        </Text>
      )}
      {s && loaded && s.vendors.length > 0 && (
        <>
          <Text testID="spending-total" style={styles.muted}>
            {`${formatTokens(s.tokens)} tokens spent in the last ${loaded.days} days`}
          </Text>
          {s.vendors.map((v) => {
            const fraction = share(v.tokens, s.tokens);
            return (
              <View key={v.vendor_id} testID={`spending-${v.vendor_id}`} style={styles.vendor}>
                <View style={styles.row}>
                  <Text style={styles.name}>{v.name}</Text>
                  <Text style={styles.value}>
                    {`${formatTokens(v.tokens)} (${shareLabel(fraction)})`}
                  </Text>
                </View>
                <View style={styles.track}>
                  <View style={[styles.bar, { width: `${fraction * 100}%` }]} />
                </View>
                <Text style={styles.small}>{vendorLine(v, formatTokens)}</Text>
              </View>
            );
          })}
        </>
      )}
    </Card>
  );
}

const makeStyles = (c: Colors) =>
  StyleSheet.create({
    muted: { color: c.mutedText },
    small: { fontSize: 12, color: c.mutedText },
    error: { color: c.error },
    vendor: { gap: 6, paddingVertical: 4 },
    row: { flexDirection: 'row', justifyContent: 'space-between', gap: 12 },
    name: { flex: 1, color: c.text },
    value: { fontWeight: '600', color: c.text, fontVariant: ['tabular-nums'] },
    track: { height: 8, borderRadius: 4, backgroundColor: c.border, overflow: 'hidden' },
    // A sliver stays visible for a vendor with a tiny share.
    bar: { height: 8, minWidth: 2, borderRadius: 4, backgroundColor: c.accent },
  });
