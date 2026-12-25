/**
 * Pure helpers for the plan dashboard, kept apart from React so `node --test` can run them
 * (tests/). Only type imports here: Node runs this file by stripping types.
 */
import type { MissedRun, PausedPlan, PlanDashboard, UpcomingRun } from './api/client';

/** The windows a person can pick, in days. */
export const HORIZONS = [7, 30, 90] as const;
export type Horizon = (typeof HORIZONS)[number];
export const DEFAULT_HORIZON: Horizon = 30;

/** Upcoming runs shown before "Show all". */
export const COLLAPSED_RUNS = 5;

/** Show API decimal strings without trailing zeros and with thousands separators. */
export function formatTokens(value: string): string {
  const negative = value.startsWith('-');
  const [whole, fraction = ''] = value.replace(/^[-+]/, '').split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const trimmed = fraction.replace(/0+$/, '');
  return `${negative ? '-' : ''}${grouped}${trimmed ? `.${trimmed}` : ''}`;
}

/** A change in tokens with an explicit sign, e.g. "+1,000" or "−400" (a real minus sign). */
export function formatDelta(value: string): string {
  const text = formatTokens(value);
  // Zero has no sign, including the "-0.00" of a window with nothing spent.
  if (text === '0' || text === '-0') return '0';
  return text.startsWith('-') ? `\u2212${text.slice(1)}` : `+${text}`;
}

export type SummaryRow = { key: string; label: string; value: string };

/**
 * The summary at the top of the dashboard. The lowest point only shows when the balance dips
 * below where it is now, which is the moment a withdrawal plan is at risk.
 */
export function summaryRows(
  d: PlanDashboard,
  days: number,
  formatWhen: (iso: string) => string,
): SummaryRow[] {
  const rows: SummaryRow[] = [
    { key: 'now', label: 'Balance now', value: formatTokens(d.balance) },
    { key: 'projected', label: `In ${days} days`, value: formatTokens(d.projected_balance) },
    { key: 'in', label: 'Bought by SIPs', value: formatDelta(d.projected_in) },
    { key: 'out', label: 'Spent by SWPs', value: formatDelta(`-${d.projected_out}`) },
  ];
  if (d.lowest_at && Number(d.lowest_balance) < Number(d.balance)) {
    rows.push({
      key: 'lowest',
      label: `Lowest, ${formatWhen(d.lowest_at)}`,
      value: formatTokens(d.lowest_balance),
    });
  }
  return rows;
}

/** A warning that the plans will take the balance below the low-balance alert, if they will. */
export function lowBalanceLine(
  d: PlanDashboard,
  formatWhen: (iso: string) => string,
): string | undefined {
  if (d.low_balance_alert === null || d.low_balance_at === null) return undefined;
  return `Drops below your alert of ${formatTokens(d.low_balance_alert)} tokens on ${formatWhen(d.low_balance_at)}.`;
}

/** How many runs fall in the window that won't post, so the card can warn about them. */
export function skippedCount(runs: UpcomingRun[]): number {
  return runs.filter((r) => r.skip_reason).length;
}

/** The line under an upcoming run: what it moves and the balance after, or why it won't post. */
export function runOutcome(run: UpcomingRun): string {
  if (run.skip_reason) return `Skipped: ${run.skip_reason}`;
  return `${formatDelta(run.tokens)} tokens, then ${formatTokens(run.balance_after)}`;
}

/** The line for a paused plan, e.g. "Paused since 12 Dec. Missed 3 runs. Resumes 19 Dec". */
export function pausedLine(p: PausedPlan, formatWhen: (iso: string) => string): string {
  const since = p.paused_at ? `Paused since ${formatWhen(p.paused_at)}. ` : 'Paused. ';
  const missed =
    p.missed_runs === 0
      ? 'No runs missed yet. '
      : `Missed ${p.missed_runs} run${p.missed_runs === 1 ? '' : 's'}. `;
  return `${since}${missed}If resumed now, next run ${formatWhen(p.resumes_at)}`;
}

/** The line for a skipped run in the recent past. */
export function missedLine(m: MissedRun, formatWhen: (iso: string) => string): string {
  return `${formatWhen(m.scheduled_for)}: ${m.reason ?? 'Skipped'}`;
}
