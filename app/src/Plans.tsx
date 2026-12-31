import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { addPlan, nextRefreshDelay, replacePlan, scheduleLabel } from './planState';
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

/** What one run would buy, e.g. "About 1000 tokens every week", or undefined if it can't be told. */
function previewRun(
  kind: PlanKind,
  cadence: Cadence,
  amount: string,
  currency: Currency | undefined,
  vendor: Vendor | undefined,
): string | undefined {
  if (!isPositiveAmount(amount)) return undefined;
  if (kind === 'sip') {
    if (!currency) return undefined;
    const tokens = Number(amount) * Number(currency.tokens_per_unit);
    return `About ${floor2(tokens)} tokens every ${EVERY[cadence]}`;
  }
  if (!vendor) return undefined;
  const units = Number(amount) / Number(vendor.tokens_per_unit);
  const rounded = trimDecimal((Math.floor(units * 10_000 + 1e-9) / 10_000).toFixed(4));
  return `About ${rounded} ${vendor.unit} every ${EVERY[cadence]}`;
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
 * makes each run; this card creates, changes, pauses, resumes, skips a run of and cancels
 * plans.
 */
export function PlansCard({
  currencies,
  vendors,
  onChange,
}: {
  currencies: Currency[];
  vendors: Vendor[];
  /** Called after the plans change here or a fresh list arrives, e.g. to refresh the dashboard. */
  onChange?: () => void;
}) {
  const { state: wallet, refresh: refreshWallet } = useWallet();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const accountId = wallet.status === 'ready' ? wallet.account.id : undefined;
  const [state, setState] = useState<PlansState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  // One entry per plan with a request in flight. A single id would re-enable plan A's buttons
  // when plan B's request finished first, letting A be paused or cancelled twice.
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [actionError, setActionError] = useState<string>();
  // The new amount being typed for one plan, or undefined when no plan is being changed.
  const [draft, setDraft] = useState<{ planId: string; amount: string }>();
  // The run someone asked to skip, until they confirm. Kept by run time, so the question goes away
  // by itself if that run posts first.
  const [skipping, setSkipping] = useState<{ planId: string; runAt: string }>();
  const byId = useMemo(() => new Map(vendors.map((v) => [v.id, v])), [vendors]);
  // A ref, so a new callback from the parent doesn't reset the refresh timer below.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const changed = useCallback(() => onChangeRef.current?.(), []);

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

  // When a plan's next run is due, fetch the plans and the wallet again so the run shows up
  // without a reload. The timer is set again whenever the plans change.
  const plans = state.status === 'ready' ? state.plans : undefined;
  // Bumped by every local change. A background list that was requested before a pause, resume,
  // cancel or create answered would otherwise put the old plan back on screen.
  const edits = useRef(0);
  useEffect(() => {
    if (!accountId || !plans) return;
    const delay = nextRefreshDelay(plans, Date.now());
    if (delay === undefined) return;
    const controller = new AbortController();
    // A new array with the same plans sets this timer again.
    const rearm = () =>
      setState((s) => (s.status === 'ready' ? { ...s, plans: [...s.plans] } : s));
    const timer = setTimeout(() => {
      const startedAt = edits.current;
      api
        .listPlans(accountId, controller.signal)
        .then((fresh) => {
          if (edits.current === startedAt) setState({ status: 'ready', plans: fresh });
          else rearm();
          changed();
        })
        .catch((e) => {
          if (e instanceof AbortedError || controller.signal.aborted) return;
          rearm(); // keep the list as it is and try again later
        });
      refreshWallet();
    }, delay);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [accountId, plans, refreshWallet, changed]);

  const replace = useCallback(
    (planId: string, next: Plan | undefined) => {
      edits.current += 1;
      setState((s) =>
        s.status === 'ready' ? { ...s, plans: replacePlan(s.plans, planId, next) } : s,
      );
      changed();
    },
    [changed],
  );

  const act = useCallback(
    (planId: string, send: () => Promise<Plan | void>, onDone?: () => void) => {
      edits.current += 1;
      setBusyIds((ids) => new Set(ids).add(planId));
      setActionError(undefined);
      send()
        .then((next) => {
          replace(planId, next || undefined);
          onDone?.();
        })
        .catch((e) => {
          // The plan was cancelled elsewhere (another device, or a tap whose answer was lost):
          // it no longer exists, so stop showing buttons that can only fail.
          if (e instanceof ApiError && e.status === 404) return replace(planId, undefined);
          setActionError(message(e));
        })
        .finally(() =>
          setBusyIds((ids) => {
            const rest = new Set(ids);
            rest.delete(planId);
            return rest;
          }),
        );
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
          const busy = busyIds.has(plan.id);
          return (
            <View key={plan.id} testID={`plan-${plan.id}`} style={styles.plan}>
              <Text style={styles.text}>{describePlan(plan, byId)}</Text>
              <Text testID={`plan-next-${plan.id}`} style={styles.small}>
                {scheduleLabel(plan, formatWhen)}
              </Text>
              {draft?.planId === plan.id ? (
                <PlanAmountForm
                  plan={plan}
                  amount={draft.amount}
                  preview={previewRun(
                    plan.kind,
                    plan.cadence,
                    draft.amount,
                    currencies.find((c) => c.code === plan.currency),
                    plan.vendor_id ? byId.get(plan.vendor_id) : undefined,
                  )}
                  busy={busy}
                  onChangeAmount={(amount) => setDraft({ planId: plan.id, amount })}
                  onSave={() =>
                    act(
                      plan.id,
                      () => api.setPlanAmount(accountId, plan, draft.amount),
                      // Another plan's form may have been opened while this one was saving.
                      () => setDraft((d) => (d?.planId === plan.id ? undefined : d)),
                    )
                  }
                  onClose={() => {
                    setDraft(undefined);
                    setActionError(undefined);
                  }}
                />
              ) : skipping?.planId === plan.id && skipping.runAt === plan.next_run_at ? (
                <>
                  <Text style={styles.text}>
                    Skip the run on {formatWhen(skipping.runAt)}? Later runs stay as planned.
                  </Text>
                  <View style={styles.actions}>
                    <Button
                      testID="plan-skip-confirm"
                      label={busy ? 'Skipping…' : 'Skip this run'}
                      disabled={busy}
                      onPress={() =>
                        act(plan.id, () => api.skipNextRun(accountId, plan.id, skipping.runAt))
                      }
                    />
                    <Button
                      secondary
                      testID="plan-skip-close"
                      label="Keep it"
                      disabled={busy}
                      onPress={() => {
                        setSkipping(undefined);
                        setActionError(undefined);
                      }}
                    />
                  </View>
                </>
              ) : (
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
                  {plan.next_run_at && (
                    <Button
                      secondary
                      testID={`plan-skip-${plan.id}`}
                      label="Skip next run"
                      disabled={busy}
                      onPress={() => {
                        setSkipping({ planId: plan.id, runAt: plan.next_run_at! });
                        setActionError(undefined);
                      }}
                    />
                  )}
                  <Button
                    secondary
                    testID={`plan-edit-${plan.id}`}
                    label="Change amount"
                    disabled={busy}
                    onPress={() => {
                      const amount = trimDecimal(plan.amount ?? plan.tokens ?? '');
                      setDraft({ planId: plan.id, amount });
                      setActionError(undefined);
                    }}
                  />
                  <Button
                    secondary
                    testID={`plan-cancel-${plan.id}`}
                    label="Cancel plan"
                    disabled={busy}
                    onPress={() => act(plan.id, () => api.cancelPlan(accountId, plan.id))}
                  />
                </View>
              )}
            </View>
          );
        })}
      {actionError && (
        <Text testID="plans-action-error" style={styles.error}>
          {actionError}
        </Text>
      )}
      {state.status === 'ready' && (
        <NewPlanForm
          accountId={accountId}
          currencies={currencies}
          vendors={vendors}
          onCreated={(plan) => {
            edits.current += 1;
            setState((s) => (s.status === 'ready' ? { ...s, plans: addPlan(s.plans, plan) } : s));
            changed();
            // The first run is due now; the refresh timer picks it up once the scheduler posts it.
          }}
        />
      )}
    </Card>
  );
}

/** Replaces a plan's buttons while its amount is being changed. */
function PlanAmountForm({
  plan,
  amount,
  preview,
  busy,
  onChangeAmount,
  onSave,
  onClose,
}: {
  plan: Plan;
  amount: string;
  preview: string | undefined;
  busy: boolean;
  onChangeAmount: (amount: string) => void;
  onSave: () => void;
  onClose: () => void;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <>
      <AmountInput
        testID="plan-edit-amount"
        value={amount}
        onChangeText={(text) => onChangeAmount(sanitizeAmount(text))}
        placeholder={plan.kind === 'sip' ? `Amount in ${plan.currency} per run` : 'Tokens per run'}
      />
      {preview && (
        <Text testID="plan-edit-preview" style={styles.text}>
          {preview}
        </Text>
      )}
      <View style={styles.actions}>
        <Button
          testID="plan-edit-save"
          label={busy ? 'Saving…' : 'Save amount'}
          disabled={busy || !isPositiveAmount(amount)}
          onPress={onSave}
        />
        <Button
          secondary
          testID="plan-edit-close"
          label="Keep as is"
          disabled={busy}
          onPress={onClose}
        />
      </View>
    </>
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
  const preview = previewRun(kind, cadence, amount, currency, vendor);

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
    actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    form: {
      gap: 10,
      paddingTop: 12,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: c.border,
    },
  });
