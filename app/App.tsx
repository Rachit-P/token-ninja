import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

import { AbortedError, api, ApiError, Currency, Vendor } from './src/api/client';
import { BuyTokens } from './src/BuyTokens';
import { PlanDashboardCard } from './src/PlanDashboard';
import { PlansCard } from './src/Plans';
import { RedeemTokens } from './src/RedeemTokens';
import { SpendingCard } from './src/Spending';
import { Colors, ThemePreference, ThemeProvider, useTheme, useThemedStyles } from './src/theme';
import { Chips } from './src/components/ui';
import { HistoryCard, WalletCard } from './src/Wallet';
import { WalletProvider } from './src/walletContext';

type Catalog = { currencies: Currency[]; vendors: Vendor[] };

const THEME_OPTIONS: { value: ThemePreference; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

export default function App() {
  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <WalletProvider>
          <Home />
        </WalletProvider>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

function ThemeToggle() {
  const { preference, setPreference } = useTheme();
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.themeRow}>
      <Text style={styles.themeLabel}>Theme</Text>
      <Chips
        options={THEME_OPTIONS}
        selected={preference}
        onSelect={setPreference}
        testIDPrefix="theme"
      />
    </View>
  );
}

function Home() {
  const styles = useThemedStyles(makeStyles);
  const { scheme } = useTheme();
  const [catalog, setCatalog] = useState<Catalog>();
  const [error, setError] = useState<string>();
  // Bumped by "Try again" to reload the catalog after a failure, instead of needing an app restart.
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  // Bumped when the plans change, so the dashboard projects again.
  const [plansVersion, setPlansVersion] = useState(0);
  const plansChanged = useCallback(() => setPlansVersion((n) => n + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    setError(undefined);
    Promise.all([api.listCurrencies(controller.signal), api.listVendors(controller.signal)])
      .then(([currencies, vendors]) => setCatalog({ currencies, vendors }))
      .catch((e) => {
        if (e instanceof AbortedError || controller.signal.aborted) return;
        setError(e instanceof ApiError ? e.message : String(e));
      });
    return () => controller.abort();
  }, [attempt]);

  return (
    <SafeAreaView style={styles.safe}>
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        // The decimal pad has no dismiss key, so scrolling closes it. Not on the web, where it would
        // take the focus out of an amount whenever the page scrolls.
        keyboardDismissMode={Platform.OS === 'web' ? 'none' : 'on-drag'}
      >
        <Text style={styles.title}>token-ninja</Text>
        <Text style={styles.subtitle}>Turn currency into compute tokens.</Text>
        <ThemeToggle />
        {error && (
          <>
            <Text testID="catalog-error" style={styles.error}>
              {error}
            </Text>
            <Pressable
              testID="catalog-retry"
              accessibilityRole="button"
              onPress={retry}
              style={styles.retry}
            >
              <Text style={styles.retryText}>Try again</Text>
            </Pressable>
          </>
        )}
        {!catalog && !error && <ActivityIndicator color={styles.title.color} />}
        {catalog && (
          <>
            <WalletCard />
            <BuyTokens currencies={catalog.currencies} />
            <RedeemTokens vendors={catalog.vendors} />
            <PlansCard
              currencies={catalog.currencies}
              vendors={catalog.vendors}
              onChange={plansChanged}
            />
            <PlanDashboardCard vendors={catalog.vendors} plansVersion={plansVersion} />
            <SpendingCard />
            <HistoryCard vendors={catalog.vendors} />
          </>
        )}
      </ScrollView>
      <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />
    </SafeAreaView>
  );
}

const makeStyles = (c: Colors) =>
  StyleSheet.create({
    safe: { flex: 1, backgroundColor: c.background },
    content: { padding: 20, gap: 16, maxWidth: 640, width: '100%', alignSelf: 'center' },
    title: { fontSize: 32, fontWeight: '700', color: c.text },
    subtitle: { fontSize: 16, color: c.mutedText },
    themeRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
    themeLabel: { fontSize: 14, color: c.mutedText },
    error: { color: c.error },
    retry: {
      alignSelf: 'flex-start',
      paddingHorizontal: 14,
      paddingVertical: 8,
      borderRadius: 999,
      backgroundColor: c.accent,
    },
    retryText: { color: c.onAccent, fontWeight: '600' },
  });
