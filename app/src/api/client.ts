import type { components } from './schema';

type Schemas = components['schemas'];
export type Currency = Schemas['CurrencyOut'];
export type Vendor = Schemas['VendorOut'];
export type PurchaseQuote = Schemas['PurchaseQuoteOut'];
export type RedemptionQuote = Schemas['RedemptionQuoteOut'];

const BASE_URL = process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:8000';
/** Give up on a request after this long instead of waiting forever on a hung connection. */
const TIMEOUT_MS = 10_000;

export class ApiError extends Error {}

/** Thrown when the caller cancelled the request; callers should ignore it, not show it. */
export class AbortedError extends Error {}

type Options = {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  /**
   * Retry once if the connection drops before a response arrives. Only for requests that are
   * safe to send twice (reads and quotes). Defaults to true for GET.
   */
  retry?: boolean;
};

/** Attempts per request when `retry` is on. */
const MAX_ATTEMPTS = 2;

async function request<T>(
  path: string,
  { method = 'GET', body, signal, retry = method === 'GET' }: Options = {},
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
          headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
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
    if (!res.ok) {
      const payload = await res.json().catch(() => null);
      throw new ApiError(errorMessage(payload, res.status));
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
};
