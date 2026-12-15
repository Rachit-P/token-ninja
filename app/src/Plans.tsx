import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';

import {
  AbortedError,
  api,
  ApiError,
  Cadence,
  Currency,
  NewPlan,
  Plan,
  PlanKind,
  Vendor,
} from './api/client';
import { AmountInput, Button, Card, Chips } from './components/ui';
import { isPositiveAmount, sanitizeAmount, trimDecimal } from './format';
import { Colors, useTheme, useThemedStyles } from './theme';
import { useWallet } from './walletContext';

const KIND_OPTIONS: { value: PlanKind; label: string }[] = [
  { value: 'sip', label: 'Buy (SIP)' },
  { value: 'swp', label: 'Spend (SWP)' },
];

const CADENCE_OPTIONS: { value: Cadence; label: string }[] = [
  { value: 'daily', label: 'Daily' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
];

const EVERY: Record<Cadence, string> = { daily: 'day', weekly: 'week', monthly: 'month' };

function message(e: unknown): string {
  return e instanceof ApiError ? e.message : String(e);
}

/** Rounds down to 2 decimals like the API does, for a preview only; the API has the final say. */
function floor2(value: number): string {
  return trimDecimal((Math.floor(value * 100 + 1e-9) / 100).toFixed(2));
}

/** Describes a plan in words, e.g. "Buy 10 USD of tokens every week". */
export function describePlan(plan: Plan, vendors: Map<string, Vendor>): string {
  const every = `every ${EVERY[plan.cadence]}`;
  if (plan.kind === 'sip') {
    return `Buy ${trimDecimal(plan.amount ?? '0')} ${plan.currency} of tokens ${every}`;
  }
  const vendor = plan.vendor_id ? vendors.get(plan.vendor_id) : undefined;
  const where = vendor?.name ?? plan.vendor_id;
  return `Spend ${trimDecimal(plan.tokens ?? '0')} tokens at ${where} ${every}`;
}

function formatWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

type PlansState =
  | { status: 'loading' }
  | { status: 'error'; error: string }
  | { status: 'ready'; plans: Plan[] };

/**
 * Recurring plans: a SIP buys tokens on a schedule and an SWP spends them. The API's scheduler
 * makes each run; this card creates, pauses, resumes and cancels plans.
 */
export function PlansCard({ currencies, vendors }: { currencies: Currency[]; vendors: Vendor[] }) {
  const { state: wallet } = useWallet();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const accountId = wallet.status === 'ready' ? wallet.account.id : undefined;
  const [state, setState] = useState<PlansState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [busyId, setBusyId] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const byId = useMemo(() => new Map(vendors.map((v) => [v.id, v])), [vendors]);

  useEffect(() => {
    if (!accountId) return;
    const controller = new AbortController();
    setState({ status: 'loading' });
    api
      .listPlans(accountId, controller.signal)
      .then((plans) => setState({ status: 'ready', plans }))
      .catch((e) => {
        if (e instanceof AbortedError || controller.signal.aborted) return;
        setState({ status: 'error', error: message(e) });
      });
    return () => controller.abort();
  }, [accountId, attempt]);

  const replace = useCallback((planId: string, next: Plan | undefined) => {
    setState((s) => {
      if (s.status !== 'ready') return s;
      const plans = next
        ? s.plans.map((p) => (p.id === planId ? next : p))
        : s.plans.filter((p) => p.id !== planId);
      return { ...s, plans };
    });
  }, []);

  const act = useCallback(
    (planId: string, send: () => Promise<Plan | void>) => {
      setBusyId(planId);
      setActionError(undefined);
      send()
        .then((next) => replace(planId, next || undefined))
        .catch((e) => setActionError(message(e)))
        .finally(() => setBusyId(undefined));
    },
    [replace],
  );

  if (!accountId) return null;

  return (
    <Card title="Recurring plans">
      <Text style={styles.muted}>
        Buy tokens on a schedule (SIP) or spend them on compute on a schedule (SWP).
      </Text>
      {state.status === 'loading' && <ActivityIndicator color={colors.text} />}
      {state.status === 'error' && (
        <>
          <Text testID="plans-error" style={styles.error}>
            {state.error}
          </Text>
          <Button testID="plans-retry" label="Try again" onPress={() => setAttempt((n) => n + 1)} />
        </>
      )}
      {state.status === 'ready' && state.plans.length === 0 && (
        <Text testID="plans-empty" style={styles.muted}>
          No plans yet.
        </Text>
      )}
      {state.status === 'ready' &&
        state.plans.map((plan) => {
          const paused = plan.status === 'paused';
          const busy = busyId === plan.id;
          return (
            <View key={plan.id} testID={`plan-${plan.id}`} style={styles.plan}>
              <Text style={styles.text}>{describePlan(plan, byId)}</Text>
              <Text testID={`plan-next-${plan.id}`} style={styles.small}>
                {paused || !plan.next_run_at
                  ? 'Paused'
                  : `Next run ${formatWhen(plan.next_run_at)}`}
              </Text>
              <View style={styles.actions}>
                <Button
                  secondary
                  testID={`plan-${paused ? 'resume' : 'pause'}-${plan.id}`}
                  label={paused ? 'Resume' : 'Pause'}
                  disabled={busy}
                  onPress={() =>
                    act(plan.id, () => api.setPlanPaused(accountId, plan.id, !paused))
                  }
                />
                <Button
                  secondary
                  testID={`plan-cancel-${plan.id}`}
                  label="Cancel plan"
                  disabled={busy}
                  onPress={() => act(plan.id, () => api.cancelPlan(accountId, plan.id))}
                />
              </View>
            </View>
          );
        })}
      {actionError && <Text style={styles.error}>{actionError}</Text>}
      {state.status === 'ready' && (
        <NewPlanForm
          accountId={accountId}
          currencies={currencies}
          vendors={vendors}
          onCreated={(plan) =>
            setState((s) => (s.status === 'ready' ? { ...s, plans: [...s.plans, plan] } : s))
          }
        />
      )}
    </Card>
  );
}

function NewPlanForm({
  accountId,
  currencies,
  vendors,
  onCreated,
}: {
  accountId: string;
  currencies: Currency[];
  vendors: Vendor[];
  onCreated: (plan: Plan) => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const [kind, setKind] = useState<PlanKind>('sip');
  const [cadence, setCadence] = useState<Cadence>('weekly');
  const [currencyCode, setCurrencyCode] = useState(currencies[0]?.code);
  const [vendorId, setVendorId] = useState(vendors[0]?.id);
  const [amount, setAmount] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();

  const currency = currencies.find((c) => c.code === currencyCode);
  const vendor = vendors.find((v) => v.id === vendorId);
  const currencyOptions = useMemo(
    () => currencies.map((c) => ({ value: c.code, label: c.code })),
    [currencies],
  );
  const vendorOptions = useMemo(
    () => vendors.map((v) => ({ value: v.id, label: v.name })),
    [vendors],
  );

  const valid = isPositiveAmount(amount) && (kind === 'sip' ? !!currency : !!vendor);
  let preview: string | undefined;
  if (valid && kind === 'sip' && currency) {
    const tokens = Number(amount) * Number(currency.tokens_per_unit);
    preview = `About ${floor2(tokens)} tokens every ${EVERY[cadence]}`;
  } else if (valid && kind === 'swp' && vendor) {
    const units = Number(amount) / Number(vendor.tokens_per_unit);
    const rounded = trimDecimal((Math.floor(units * 10_000 + 1e-9) / 10_000).toFixed(4));
    preview = `About ${rounded} ${vendor.unit} every ${EVERY[cadence]}`;
  }

  const edit = <T,>(set: (value: T) => void) => (value: T) => {
    set(value);
    setStatus(undefined);
  };

  const submit = () => {
    const body: NewPlan =
      kind === 'sip'
        ? { kind, cadence, currency: currencyCode, amount }
        : { kind, cadence, vendor_id: vendorId, tokens: amount };
    setSubmitting(true);
    setStatus(undefined);
    api
      .createPlan(accountId, body)
      .then((plan) => {
        onCreated(plan);
        setAmount('');
        setStatus({ ok: true, text: 'Plan created. Its first run is now.' });
      })
      .catch((e) => setStatus({ ok: false, text: message(e) }))
      .finally(() => setSubmitting(false));
  };

  return (
    <View style={styles.form}>
      <Text style={styles.heading}>New plan</Text>
      <Chips
        options={KIND_OPTIONS}
        selected={kind}
        onSelect={edit(setKind)}
        testIDPrefix="plan-kind"
      />
      <Chips
        options={CADENCE_OPTIONS}
        selected={cadence}
        onSelect={edit(setCadence)}
        testIDPrefix="plan-cadence"
      />
      {kind === 'sip' ? (
        <Chips
          options={currencyOptions}
          selected={currencyCode}
          onSelect={edit(setCurrencyCode)}
          testIDPrefix="plan-currency"
        />
      ) : (
        <Chips
          options={vendorOptions}
          selected={vendorId}
          onSelect={edit(setVendorId)}
          testIDPrefix="plan-vendor"
        />
      )}
      <AmountInput
        testID="plan-amount"
        value={amount}
        onChangeText={(t) => edit(setAmount)(sanitizeAmount(t))}
        placeholder={
          kind === 'sip' ? `Amount in ${currencyCode ?? 'currency'} per run` : 'Tokens per run'
        }
      />
      {preview && (
        <Text testID="plan-preview" style={styles.text}>
          {preview}
        </Text>
      )}
      <Button
        testID="plan-create"
        label={submitting ? 'Creating…' : 'Create plan'}
        disabled={!valid || submitting}
        onPress={submit}
      />
      {status && (
        <Text testID="plan-status" style={status.ok ? styles.success : styles.error}>
          {status.text}
        </Text>
      )}
    </View>
  );
}

const makeStyles = (c: Colors) =>
  StyleSheet.create({
    text: { color: c.text },
    muted: { color: c.mutedText },
    small: { fontSize: 12, color: c.mutedText },
    error: { color: c.error },
    success: { color: c.success, fontWeight: '500' },
    heading: { fontSize: 16, fontWeight: '600', color: c.text },
    plan: {
      gap: 6,
      paddingVertical: 10,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: c.border,
    },
    actions: { flexDirection: 'row', gap: 8 },
    form: {
      gap: 10,
      paddingTop: 12,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: c.border,
    },
  });
