import { useCallback, useEffect, useRef, useState } from 'react';

import { AbortedError, api, ApiError, EntryKind, LedgerEntry } from './api/client';

type Loaded = {
  kind: EntryKind;
  entries: LedgerEntry[];
  /** Pass to the ledger to load older entries; undefined when there are none. */
  nextBeforeId: number | undefined;
};

function message(e: unknown): string {
  return e instanceof ApiError ? e.message : String(e);
}

/**
 * The wallet's transactions of one kind, a page at a time, or nothing while `kind` is undefined.
 *
 * `newestEntry` changes with every new ledger entry. The list then starts over from its first
 * page, so it can't miss an entry that a plan made while the app was open.
 */
export function useFilteredHistory(
  accountId: string | undefined,
  kind: EntryKind | undefined,
  newestEntry: number | undefined,
) {
  const [loaded, setLoaded] = useState<Loaded>();
  const [error, setError] = useState<string>();
  const [loadingMore, setLoadingMore] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // Cancels "Show older" when the list it would add to is replaced.
  const list = useRef<AbortController>(undefined);

  useEffect(() => {
    setError(undefined);
    setLoadingMore(false);
    if (!accountId || !kind) return;
    const controller = new AbortController();
    list.current = controller;
    api
      .getLedger(accountId, undefined, controller.signal, kind)
      .then((page) => {
        if (controller.signal.aborted) return;
        setLoaded({ kind, entries: page.entries, nextBeforeId: page.next_before_id ?? undefined });
      })
      .catch((e) => {
        if (e instanceof AbortedError || controller.signal.aborted) return;
        setError(message(e));
      });
    return () => controller.abort();
  }, [accountId, kind, newestEntry, attempt]);

  // Another kind's entries must never show under this filter while the new ones load.
  const current = loaded && loaded.kind === kind ? loaded : undefined;
  const cursor = current?.nextBeforeId;

  const loadMore = useCallback(() => {
    const controller = list.current;
    if (!accountId || !kind || cursor === undefined || !controller) return;
    setLoadingMore(true);
    setError(undefined);
    api
      .getLedger(accountId, cursor, controller.signal, kind)
      .then((page) => {
        if (controller.signal.aborted) return;
        setLoaded((l) =>
          l && l.kind === kind && l.nextBeforeId === cursor
            ? {
                kind,
                entries: [...l.entries, ...page.entries],
                nextBeforeId: page.next_before_id ?? undefined,
              }
            : l,
        );
        setLoadingMore(false);
      })
      .catch((e) => {
        if (e instanceof AbortedError || controller.signal.aborted) return;
        setError(message(e));
        setLoadingMore(false);
      });
  }, [accountId, kind, cursor]);

  return {
    entries: current?.entries,
    hasMore: cursor !== undefined,
    error,
    loadingMore,
    loadMore,
    retry: useCallback(() => setAttempt((n) => n + 1), []),
  };
}
