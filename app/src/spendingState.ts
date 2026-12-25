/**
 * Pure helpers for the spending card, kept apart from React so `node --test` can run them
 * (tests/). Only type imports from the app here: Node runs this file by stripping types.
 */
import type { VendorSpending } from './api/client';

/** The windows a person can pick, in days. */
export const WINDOWS = [7, 30, 90] as const;
export type Window = (typeof WINDOWS)[number];
export const DEFAULT_WINDOW: Window = 30;

/** A vendor's part of everything spent, from 0 to 1. */
export function share(tokens: string, total: string): number {
  const all = Number(total);
  return all > 0 ? Number(tokens) / all : 0;
}

/** A share in whole percent. A small one says "<1%", so a real spend never reads as nothing. */
export function shareLabel(fraction: number): string {
  if (fraction > 0 && fraction < 0.01) return '<1%';
  // Likewise, "100%" is kept for the only vendor.
  if (fraction < 1 && fraction > 0.99) return '>99%';
  return `${Math.round(fraction * 100)}%`;
}

/** The line under a vendor, e.g. "2.5 GPU-hour in 3 spends". */
export function vendorLine(v: VendorSpending, format: (value: string) => string): string {
  return `${format(v.units)} ${v.unit} in ${v.count} spend${v.count === 1 ? '' : 's'}`;
}
