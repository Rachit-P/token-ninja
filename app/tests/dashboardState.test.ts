// Unit tests for the plan dashboard's helpers. Run with `npm test` (node --test).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { PausedPlan, PlanDashboard, UpcomingRun } from '../src/api/client';
import {
  formatDelta,
  formatTokens,
  lowBalanceLine,
  missedLine,
  pausedLine,
  runOutcome,
  skippedCount,
  summaryRows,
} from '../src/dashboardState.ts';

const when = (iso: string) => iso.slice(0, 10);

function run(overrides: Partial<UpcomingRun> = {}): UpcomingRun {
  return {
    plan_id: 'p1',
    kind: 'sip',
    scheduled_for: '2026-12-20T09:00:00Z',
    tokens: '1000.00',
    balance_after: '2600.00',
    skip_reason: null,
    overdue: false,
    ...overrides,
  };
}

function dashboard(overrides: Partial<PlanDashboard> = {}): PlanDashboard {
  return {
    as_of: '2026-12-18T09:00:00Z',
    until: '2027-01-17T09:00:00Z',
    balance: '1600.00',
    projected_balance: '4800.00',
    projected_in: '4000.00',
    projected_out: '800.00',
    lowest_balance: '1600.00',
    lowest_at: null,
    low_balance_alert: null,
    low_balance_at: null,
    upcoming: [],
    upcoming_truncated: false,
    paused: [],
    missed: [],
    ...overrides,
  };
}

test('tokens drop trailing zeros and group thousands', () => {
  assert.equal(formatTokens('1234567.50'), '1,234,567.5');
  assert.equal(formatTokens('1000.00'), '1,000');
  assert.equal(formatTokens('-400.00'), '-400');
  assert.equal(formatTokens('0.00'), '0');
  assert.equal(formatTokens('999'), '999');
});

test('deltas always carry a sign, with a real minus', () => {
  assert.equal(formatDelta('1000.00'), '+1,000');
  assert.equal(formatDelta('-400.00'), '\u2212400');
  assert.equal(formatDelta('0.00'), '0');
  assert.equal(formatDelta('-0.00'), '0');
});

test('summary shows balance now, projected, in and out', () => {
  const rows = summaryRows(dashboard(), 30, when);
  assert.deepEqual(
    rows.map((r) => [r.key, r.label, r.value]),
    [
      ['now', 'Balance now', '1,600'],
      ['projected', 'In 30 days', '4,800'],
      ['in', 'Bought by SIPs', '+4,000'],
      ['out', 'Spent by SWPs', '\u2212800'],
    ],
  );
  const nothingSpent = summaryRows(dashboard({ projected_out: '0.00' }), 30, when);
  assert.equal(nothingSpent.find((r) => r.key === 'out')?.value, '0');
});

test('summary adds the lowest point only when the balance dips below now', () => {
  const dip = summaryRows(
    dashboard({ lowest_balance: '50.00', lowest_at: '2026-12-21T09:00:00Z' }),
    7,
    when,
  );
  assert.deepEqual(dip.at(-1), { key: 'lowest', label: 'Lowest, 2026-12-21', value: '50' });
  const flat = summaryRows(dashboard({ lowest_at: '2026-12-21T09:00:00Z' }), 7, when);
  assert.equal(flat.length, 4);
});

test('a run shows what it moves, or why it is skipped', () => {
  assert.equal(runOutcome(run()), '+1,000 tokens, then 2,600');
  assert.equal(
    runOutcome(run({ kind: 'swp', tokens: '-250.00', balance_after: '50.00' })),
    '\u2212250 tokens, then 50',
  );
  const skipped = run({ tokens: '0.00', skip_reason: 'Not enough tokens at that point' });
  assert.equal(runOutcome(skipped), 'Skipped: Not enough tokens at that point');
  assert.equal(skippedCount([run(), skipped, skipped]), 2);
});

test('paused and missed lines', () => {
  const paused: PausedPlan = {
    plan_id: 'p1',
    kind: 'sip',
    paused_at: '2026-12-12T09:00:00Z',
    missed_runs: 3,
    resumes_at: '2026-12-19T09:00:00Z',
  };
  assert.equal(
    pausedLine(paused, when),
    'Paused since 2026-12-12. Missed 3 runs. If resumed now, next run 2026-12-19',
  );
  assert.equal(
    pausedLine({ ...paused, missed_runs: 1, paused_at: null }, when),
    'Paused. Missed 1 run. If resumed now, next run 2026-12-19',
  );
  assert.match(pausedLine({ ...paused, missed_runs: 0 }, when), /No runs missed yet/);
  assert.equal(
    missedLine(
      { plan_id: 'p1', kind: 'sip', scheduled_for: '2026-12-10T09:00:00Z', reason: 'Gone' },
      when,
    ),
    '2026-12-10: Gone',
  );
});

test('the dashboard warns only when plans will take the balance below the alert', () => {
  assert.equal(lowBalanceLine(dashboard(), when), undefined);
  assert.equal(lowBalanceLine(dashboard({ low_balance_alert: '1500.00' }), when), undefined);
  assert.equal(
    lowBalanceLine(
      dashboard({ low_balance_alert: '1500.00', low_balance_at: '2026-12-28T09:00:00Z' }),
      when,
    ),
    'Drops below your alert of 1,500 tokens on 2026-12-28.',
  );
});
