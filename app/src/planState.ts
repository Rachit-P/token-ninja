/**
 * Pure helpers for the plans card, kept apart from React so `node --test` can run them (tests/).
 */
import type { Plan } from './api/client';

/** Wait this long after a run is due before looking: the scheduler needs a moment to post it. */
export const RUN_GRACE_MS = 10_000;
/** How often to look again while a run is overdue (the scheduler checks every 60 s by default). */
export const OVERDUE_POLL_MS = 30_000;
/** Never set one timer longer than this; it is set again after it fires. */
export const MAX_WAIT_MS = 60 * 60 * 1000;

/**
 * How long until the plans and wallet should be fetched again to show the next scheduled run, or
 * undefined when no plan is active. Without this, "Next run" stays on a time that has passed and
 * the balance misses the run until the app is reloaded.
 */
export function nextRefreshDelay(plans: Plan[], nowMs: number): number | undefined {
  let earliest = Infinity;
  for (const plan of plans) {
    if (plan.status !== 'active' || !plan.next_run_at) continue;
    const at = Date.parse(plan.next_run_at);
    if (!Number.isNaN(at)) earliest = Math.min(earliest, at);
  }
  if (earliest === Infinity) return undefined;
  const wait = earliest + RUN_GRACE_MS - nowMs;
  return Math.min(Math.max(wait, wait > 0 ? 1000 : OVERDUE_POLL_MS), MAX_WAIT_MS);
}

/**
 * The plan's schedule line: when it runs next, or since when it has been paused. `formatWhen`
 * turns an ISO time into the reader's local date and time.
 */
export function scheduleLabel(plan: Plan, formatWhen: (iso: string) => string): string {
  if (plan.status === 'paused') {
    return plan.paused_at ? `Paused since ${formatWhen(plan.paused_at)}` : 'Paused';
  }
  return plan.next_run_at ? `Next run ${formatWhen(plan.next_run_at)}` : 'Paused';
}

/** The plans after a pause, resume or cancel answered: `next` replaces the plan, or removes it. */
export function replacePlan(plans: Plan[], planId: string, next: Plan | undefined): Plan[] {
  return next ? plans.map((p) => (p.id === planId ? next : p)) : plans.filter((p) => p.id !== planId);
}

/** Adds a just-created plan unless a refresh already brought it in. */
export function addPlan(plans: Plan[], plan: Plan): Plan[] {
  return plans.some((p) => p.id === plan.id) ? plans : [...plans, plan];
}
