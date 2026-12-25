import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';

import { AbortedError, api, ApiError, Plan, PlanDashboard, Vendor } from './api/client';
import { Button, Card, Chips } from './components/ui';
import {
  COLLAPSED_RUNS,
  DEFAULT_HORIZON,
  Horizon,
  HORIZONS,
  lowBalanceLine,
  missedLine,
  pausedLine,
  runOutcome,
  skippedCount,
  summaryRows,
} from './dashboardState';
import { describePlan } from './Plans';
import { Colors, useTheme, useThemedStyles } from './theme';
import { useWallet } from './walletContext';

const HORIZON_OPTIONS = HORIZONS.map((d) => ({ value: String(d), label: `${d} days` }));

function formatWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatDay(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

type Loaded = { dashboard: PlanDashboard; plans: Map<string, Plan>; days: Horizon };

/**
 * What the recurring plans will do next: upcoming runs, the projected balance, and instalments
 * that were missed or are paused. The API projects it with the scheduler's own rules.
 *
 * `plansVersion` changes whenever the plans card creates, pauses, resumes or cancels a plan or
 * sees a run post, so the projection follows without a reload.
 */
export function PlanDashboardCard({
  vendors,
  plansVersion,
}: {
  vendors: Vendor[];
  plansVersion: number;
}) {
  const { state: wallet } = useWallet();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const accountId = wallet.status === 'ready' ? wallet.account.id : undefined;
  // The balance is part of the projection, so a buy or spend made by hand refreshes it too.
  const balance = wallet.status === 'ready' ? wallet.account.balance : undefined;
  // So is the low-balance alert, which the dashboard says when the plans will reach.
  const alert = wallet.status === 'ready' ? wallet.account.low_balance_alert : undefined;
  const [days, setDays] = useState<Horizon>(DEFAULT_HORIZON);
  const [loaded, setLoaded] = useState<Loaded>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const byId = useMemo(() => new Map(vendors.map((v) => [v.id, v])), [vendors]);

  useEffect(() => {
    if (!accountId) return;
    const controller = new AbortController();
    setError(undefined);
    // Keep showing the last projection while the new one loads, so the card doesn't flicker.
    Promise.all([
      api.getPlanDashboard(accountId, days, controller.signal),
      api.listPlans(accountId, controller.signal),
    ])
      .then(([dashboard, plans]) =>
        setLoaded({ dashboard, plans: new Map(plans.map((p) => [p.id, p])), days }),
      )
      .catch((e) => {
        if (e instanceof AbortedError || controller.signal.aborted) return;
        setError(e instanceof ApiError ? e.message : String(e));
      });
    return () => controller.abort();
  }, [accountId, days, balance, alert, plansVersion, attempt]);

  if (!accountId) return null;

  const describe = (planId: string, kind: string) => {
    const plan = loaded?.plans.get(planId);
    return plan ? describePlan(plan, byId) : kind === 'sip' ? 'A SIP' : 'An SWP';
  };

  const d = loaded?.dashboard;
  const runs = d ? (expanded ? d.upcoming : d.upcoming.slice(0, COLLAPSED_RUNS)) : [];
  const lowBalance = d && lowBalanceLine(d, formatDay);
  const skipped = d ? skippedCount(d.upcoming) : 0;

  return (
    <Card title="Plan dashboard">
      <Chips
        options={HORIZON_OPTIONS}
        selected={String(days)}
        onSelect={(value) => setDays(Number(value) as Horizon)}
        testIDPrefix="dashboard-days"
      />
      {!d && !error && <ActivityIndicator color={colors.text} />}
      {error && (
        <>
          <Text testID="dashboard-error" style={styles.error}>
            {error}
          </Text>
          <Button
            testID="dashboard-retry"
            label="Try again"
            onPress={() => setAttempt((n) => n + 1)}
          />
        </>
      )}
      {d && loaded && (
        <>
          <View style={styles.summary}>
            {summaryRows(d, loaded.days, formatDay).map((row) => (
              <View key={row.key} style={styles.summaryRow}>
                <Text style={styles.muted}>{row.label}</Text>
                <Text testID={`dashboard-${row.key}`} style={styles.value}>
                  {row.value}
                </Text>
              </View>
            ))}
          </View>
          {lowBalance && (
            <Text testID="dashboard-low-balance" style={styles.error}>
              {lowBalance}
            </Text>
          )}
          <Text style={styles.small}>Assumes no other buys or spends and today's prices.</Text>

          <Text style={styles.heading}>Upcoming runs</Text>
          {skipped > 0 && (
            <Text testID="dashboard-skip-warning" style={styles.error}>
              {skipped} run{skipped === 1 ? '' : 's'} in this window won't post.
            </Text>
          )}
          {d.upcoming.length === 0 && (
            <Text testID="dashboard-upcoming-empty" style={styles.muted}>
              No runs in the next {loaded.days} days.
            </Text>
          )}
          {runs.map((run, i) => (
            <View
              key={`${run.plan_id}-${run.scheduled_for}`}
              testID={`dashboard-run-${i}`}
              style={styles.row}
            >
              <Text style={styles.small}>
                {formatWhen(run.scheduled_for)}
                {run.overdue ? ' · due now' : ''}
              </Text>
              <Text style={styles.text}>{describe(run.plan_id, run.kind)}</Text>
              <Text style={run.skip_reason ? styles.error : styles.muted}>{runOutcome(run)}</Text>
            </View>
          ))}
          {d.upcoming.length > COLLAPSED_RUNS && (
            <Button
              secondary
              testID="dashboard-more"
              label={expanded ? 'Show fewer' : `Show all ${d.upcoming.length}`}
              onPress={() => setExpanded((e) => !e)}
            />
          )}
          {d.upcoming_truncated && expanded && (
            <Text style={styles.small}>Later runs are left out here but counted above.</Text>
          )}

          {d.paused.length > 0 && <Text style={styles.heading}>Paused</Text>}
          {d.paused.map((p) => (
            <View key={p.plan_id} testID={`dashboard-paused-${p.plan_id}`} style={styles.row}>
              <Text style={styles.text}>{describe(p.plan_id, p.kind)}</Text>
              <Text style={styles.muted}>{pausedLine(p, formatDay)}</Text>
            </View>
          ))}

          {d.missed.length > 0 && <Text style={styles.heading}>Missed recently</Text>}
          {d.missed.map((m, i) => (
            <View
              key={`${m.plan_id}-${m.scheduled_for}`}
              testID={`dashboard-missed-${i}`}
              style={styles.row}
            >
              <Text style={styles.text}>{describe(m.plan_id, m.kind)}</Text>
              <Text style={styles.muted}>{missedLine(m, formatWhen)}</Text>
            </View>
          ))}
        </>
      )}
    </Card>
  );
}

const makeStyles = (c: Colors) =>
  StyleSheet.create({
    text: { color: c.text },
    muted: { color: c.mutedText },
    small: { fontSize: 12, color: c.mutedText },
    error: { color: c.error },
    heading: { fontSize: 16, fontWeight: '600', color: c.text, marginTop: 4 },
    value: { fontSize: 16, fontWeight: '600', color: c.text, fontVariant: ['tabular-nums'] },
    summary: { gap: 6 },
    summaryRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
    row: {
      gap: 4,
      paddingVertical: 8,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: c.border,
    },
  });
