// Unit tests for the plans card's helpers. Run with `npm test` (node --test).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Plan } from '../src/api/client';
import {
  addPlan,
  MAX_WAIT_MS,
  nextRefreshDelay,
  OVERDUE_POLL_MS,
  replacePlan,
  RUN_GRACE_MS,
  scheduleLabel,
} from '../src/planState.ts';

const NOW = Date.parse('2026-12-16T10:00:00Z');

function plan(id: string, status: Plan['status'], nextRunAt: string | null): Plan {
  return {
    id,
    account_id: 'a1',
    kind: 'sip',
    cadence: 'daily',
    currency: 'USD',
    amount: '1.00',
    vendor_id: null,
    tokens: null,
    status,
    anchor_at: '2026-12-16T09:00:00Z',
    next_run_at: nextRunAt,
    paused_at: status === 'paused' ? '2026-12-16T09:30:00Z' : null,
    created_at: '2026-12-16T09:00:00Z',
  };
}

test('no timer without an active plan', () => {
  assert.equal(nextRefreshDelay([], NOW), undefined);
  assert.equal(nextRefreshDelay([plan('p', 'paused', null)], NOW), undefined);
});

test('looks again just after the earliest active run is due', () => {
  const plans = [
    plan('later', 'active', '2026-12-16T10:05:00Z'),
    plan('soon', 'active', '2026-12-16T10:01:00Z'),
    plan('paused', 'paused', '2026-12-16T10:00:30Z'),
  ];
  assert.equal(nextRefreshDelay(plans, NOW), 60_000 + RUN_GRACE_MS);
});

test('polls while a run is overdue, e.g. the scheduler has not got to it yet', () => {
  assert.equal(nextRefreshDelay([plan('p', 'active', '2026-12-16T09:59:00Z')], NOW), OVERDUE_POLL_MS);
});

test('a far-off monthly run waits at most an hour per timer', () => {
  assert.equal(nextRefreshDelay([plan('p', 'active', '2027-01-16T10:00:00Z')], NOW), MAX_WAIT_MS);
});

test('replacing and removing plans', () => {
  const a = plan('a', 'active', '2026-12-16T10:05:00Z');
  const b = plan('b', 'active', '2026-12-16T10:05:00Z');
  const paused = { ...a, status: 'paused' as const, next_run_at: null };
  assert.deepEqual(replacePlan([a, b], 'a', paused), [paused, b]);
  assert.deepEqual(replacePlan([a, b], 'a', undefined), [b]);
});

test('a created plan that a refresh already brought in is not listed twice', () => {
  const a = plan('a', 'active', '2026-12-16T10:05:00Z');
  assert.deepEqual(addPlan([a], a), [a]);
});

test('the schedule line shows the next run, or since when the plan is paused', () => {
  const fmt = (iso: string) => `<${iso}>`;
  assert.equal(scheduleLabel(plan('a', 'active', '2026-12-17T09:00:00Z'), fmt), 'Next run <2026-12-17T09:00:00Z>');
  assert.equal(scheduleLabel(plan('p', 'paused', null), fmt), 'Paused since <2026-12-16T09:30:00Z>');
  // Plans paused before the API recorded when.
  assert.equal(scheduleLabel({ ...plan('p', 'paused', null), paused_at: null }, fmt), 'Paused');
});
