import type { components } from './schema';

type Schemas = components['schemas'];
export type Currency = Schemas['CurrencyOut'];
export type Vendor = Schemas['VendorOut'];
export type PurchaseQuote = Schemas['PurchaseQuoteOut'];
export type RedemptionQuote = Schemas['RedemptionQuoteOut'];
export type Account = Schemas['AccountOut'];
export type LedgerEntry = Schemas['LedgerEntryOut'];
export type EntryKind = Schemas['EntryKind'];
export type LedgerPage = Schemas['LedgerPage'];
export type PostedEntry = Schemas['PostedEntryOut'];
export type Plan = Schemas['PlanOut'];
export type NewPlan = Schemas['PlanIn'];
export type Cadence = Schemas['Cadence'];
export type PlanKind = Schemas['PlanKind'];
export type PlanDashboard = Schemas['PlanDashboardOut'];
export type UpcomingRun = Schemas['UpcomingRunOut'];
export type PausedPlan = Schemas['PausedPlanOut'];
export type MissedRun = Schemas['MissedRunOut'];
export type Spending = Schemas['SpendingOut'];
export type VendorSpending = Schemas['VendorSpendingOut'];

const BASE_URL = process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:8000';
/** Give up on a request after this long instead of waiting forever on a hung connection. */
const TIMEOUT_MS = 10_000;

export class ApiError extends Error {
  constructor(
    message: string,
    /** The HTTP status, or undefined when no response arrived. */
    readonly status?: number,
  ) {
    super(message);
  }
}

/** Thrown when the caller cancelled the request; callers should ignore it, not show it. */
export class AbortedError extends Error {}

type Options = {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /**
   * Retry once if the connection drops before a response arrives. Only for requests that are
   * safe to send twice (reads, quotes, and writes that carry an Idempotency-Key). Defaults to
   * true for GET.
   */
  retry?: boolean;
};

/** Attempts per request when `retry` is on. */
const MAX_ATTEMPTS = 2;

async function request<T>(
  path: string,
  { method = 'GET', body, headers, signal, retry = method === 'GET' }: Options = {},
): Promise<T> {
  // One controller per request, fired by either the caller's signal or the timeout.
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, TIMEOUT_MS);
  const onCallerAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  signal?.addEventListener('abort', onCallerAbort);

  try {
    let res: Response | undefined;
    for (let attempt = 1; res === undefined; attempt++) {
      try {
        res = await fetch(`${BASE_URL}${path}`, {
          method,
          headers: {
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
            ...headers,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
      } catch {
        if (timedOut) throw new ApiError('The API took too long to respond. Try again.');
        if (signal?.aborted) throw new AbortedError();
        // A keep-alive connection the server already closed fails the next request at once.
        // iOS retries that itself only for GETs, so retry safe POSTs (quotes) here too.
        if (retry && attempt < MAX_ATTEMPTS) continue;
        throw new ApiError(`Can't reach the API at ${BASE_URL}`);
      }
    }
    if (res.status === 204) return undefined as T;
    if (!res.ok) {
      const payload = await res.json().catch(() => null);
      throw new ApiError(errorMessage(payload, res.status), res.status);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onCallerAbort);
  }
}

/** FastAPI sends `detail` as a string, or as a list of validation errors for a 422. */
function errorMessage(payload: unknown, status: number): string {
  const detail = (payload as { detail?: unknown } | null)?.detail;
  if (typeof detail === 'string') return detail;
  if (Array.isArray(detail) && typeof detail[0]?.msg === 'string') {
    return status === 422 ? `Check the amount: ${detail[0].msg}` : detail[0].msg;
  }
  return `Request failed (${status})`;
}

/** History entries fetched per page. */
export const LEDGER_PAGE_SIZE = 20;

export const api = {
  listCurrencies: (signal?: AbortSignal) => request<Currency[]>('/v1/currencies', { signal }),
  listVendors: (signal?: AbortSignal) => request<Vendor[]>('/v1/vendors', { signal }),
  quotePurchase: (currency: string, amount: string, signal?: AbortSignal) =>
    request<PurchaseQuote>('/v1/quotes/purchase', {
      method: 'POST',
      body: { currency, amount },
      signal,
      retry: true, // quotes change nothing, so sending one twice is harmless
    }),
  quoteRedemption: (vendorId: string, tokens: string, signal?: AbortSignal) =>
    request<RedemptionQuote>('/v1/quotes/redemption', {
      method: 'POST',
      body: { vendor_id: vendorId, tokens },
      signal,
      retry: true,
    }),

  createAccount: (name: string, signal?: AbortSignal) =>
    // Not retried: a retry after a dropped response would create a second, empty account.
    request<Account>('/v1/accounts', { method: 'POST', body: { name }, signal }),
  getAccount: (accountId: string, signal?: AbortSignal) =>
    request<Account>(`/v1/accounts/${encodeURIComponent(accountId)}`, { signal }),
  /** Sets the low-balance alert, in tokens, or turns it off with null. */
  setLowBalanceAlert: (accountId: string, tokens: string | null) =>
    request<Account>(`/v1/accounts/${encodeURIComponent(accountId)}`, {
      method: 'PATCH',
      body: { low_balance_alert: tokens },
      retry: true, // setting the same alert twice is harmless
    }),
  /** One page of the ledger, newest first: everything, or only one kind of entry. */
  getLedger: (accountId: string, beforeId?: number, signal?: AbortSignal, kind?: EntryKind) =>
    request<LedgerPage>(
      `/v1/accounts/${encodeURIComponent(accountId)}/ledger?limit=${LEDGER_PAGE_SIZE}` +
        (beforeId === undefined ? '' : `&before_id=${beforeId}`) +
        (kind === undefined ? '' : `&kind=${kind}`),
      { signal },
    ),
  /** Where the whole ledger can be downloaded as CSV. Opened by the browser, not fetched here. */
  ledgerCsvUrl: (accountId: string) =>
    `${BASE_URL}/v1/accounts/${encodeURIComponent(accountId)}/ledger.csv`,
  buyTokens: (accountId: string, currency: string, amount: string, idempotencyKey: string) =>
    request<PostedEntry>(`/v1/accounts/${encodeURIComponent(accountId)}/purchases`, {
      method: 'POST',
      body: { currency, amount },
      headers: { 'Idempotency-Key': idempotencyKey },
      retry: true, // the key makes a resend apply only once
    }),
  redeemTokens: (accountId: string, vendorId: string, tokens: string, idempotencyKey: string) =>
    request<PostedEntry>(`/v1/accounts/${encodeURIComponent(accountId)}/redemptions`, {
      method: 'POST',
      body: { vendor_id: vendorId, tokens },
      headers: { 'Idempotency-Key': idempotencyKey },
      retry: true,
    }),

  listPlans: (accountId: string, signal?: AbortSignal) =>
    request<Plan[]>(`/v1/accounts/${encodeURIComponent(accountId)}/plans`, { signal }),
  // Not retried: a retry after a dropped response would create the plan twice.
  createPlan: (accountId: string, plan: NewPlan) =>
    request<Plan>(`/v1/accounts/${encodeURIComponent(accountId)}/plans`, {
      method: 'POST',
      body: plan,
    }),
  setPlanPaused: (accountId: string, planId: string, paused: boolean) =>
    request<Plan>(planPath(accountId, planId), {
      method: 'PATCH',
      body: { status: paused ? 'paused' : 'active' },
      retry: true, // setting the same status twice is harmless
    }),
  /** Changes what each run buys (a SIP's currency amount) or spends (an SWP's tokens). */
  setPlanAmount: (accountId: string, plan: Plan, amount: string) =>
    request<Plan>(planPath(accountId, plan.id), {
      method: 'PATCH',
      body: plan.kind === 'sip' ? { amount } : { tokens: amount },
      retry: true, // setting the same amount twice is harmless
    }),
  /** Skips the plan's next run. It names the run, so sending it twice can't skip two. */
  skipNextRun: (accountId: string, planId: string, runAt: string) =>
    request<Plan>(`${planPath(accountId, planId)}/skip`, {
      method: 'POST',
      body: { run_at: runAt },
      retry: true,
    }),
  cancelPlan: (accountId: string, planId: string) =>
    request<void>(planPath(accountId, planId), { method: 'DELETE', retry: true }),
  getPlanDashboard: (accountId: string, days: number, signal?: AbortSignal) =>
    request<PlanDashboard>(
      `/v1/accounts/${encodeURIComponent(accountId)}/plan-dashboard?days=${days}`,
      { signal },
    ),
  getSpending: (accountId: string, days: number, signal?: AbortSignal) =>
    request<Spending>(`/v1/accounts/${encodeURIComponent(accountId)}/spending?days=${days}`, {
      signal,
    }),
};

function planPath(accountId: string, planId: string): string {
  return `/v1/accounts/${encodeURIComponent(accountId)}/plans/${encodeURIComponent(planId)}`;
}

/**
 * A fresh key for one buy or spend. Sent with the request so a retry of it is applied only once.
 * It only needs to be unique per account, not secret.
 */
export function newIdempotencyKey(): string {
  const random = () => Math.random().toString(36).slice(2, 10);
  return `${Date.now().toString(36)}-${random()}${random()}`;
}
