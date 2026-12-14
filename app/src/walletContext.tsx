import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  createContext,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {
  AbortedError,
  Account,
  api,
  ApiError,
  LedgerEntry,
  newIdempotencyKey,
  PostedEntry,
} from './api/client';

/** Where the wallet's account id is kept between launches. */
export const ACCOUNT_STORAGE_KEY = 'token-ninja.account';

const DEFAULT_NAME = 'My wallet';

export type WalletState =
  | { status: 'loading' }
  | { status: 'none' }
  | { status: 'error'; error: string }
  | {
      status: 'ready';
      account: Account;
      /** Newest first. */
      entries: LedgerEntry[];
      /** Pass to the ledger to load older entries; undefined when there are none. */
      nextBeforeId: number | undefined;
    };

type WalletContextValue = {
  state: WalletState;
  creating: boolean;
  createError: string | undefined;
  create: () => void;
  reload: () => void;
  loadingMore: boolean;
  loadMoreError: string | undefined;
  loadMore: () => void;
  buy: (currency: string, amount: string) => Promise<PostedEntry>;
  redeem: (vendorId: string, tokens: string) => Promise<PostedEntry>;
};

const WalletContext = createContext<WalletContextValue | undefined>(undefined);

function message(e: unknown): string {
  return e instanceof ApiError ? e.message : String(e);
}

/**
 * The user's token wallet: one account on the API, its balance and its history.
 *
 * There is no sign-in yet, so the account id saved on the device is what identifies the wallet.
 */
export function WalletProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<WalletState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string>();
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string>();
  // Read inside callbacks without re-creating them on every balance change.
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    const controller = new AbortController();
    setState({ status: 'loading' });
    (async () => {
      const accountId = await AsyncStorage.getItem(ACCOUNT_STORAGE_KEY).catch(() => null);
      if (!accountId) return setState({ status: 'none' });
      try {
        const [account, page] = await Promise.all([
          api.getAccount(accountId, controller.signal),
          api.getLedger(accountId, undefined, controller.signal),
        ]);
        setState({
          status: 'ready',
          account,
          entries: page.entries,
          nextBeforeId: page.next_before_id ?? undefined,
        });
      } catch (e) {
        if (e instanceof AbortedError || controller.signal.aborted) return;
        if (e instanceof ApiError && e.status === 404) {
          // The API no longer knows this account (e.g. a fresh local database): start over.
          await AsyncStorage.removeItem(ACCOUNT_STORAGE_KEY).catch(() => {});
          return setState({ status: 'none' });
        }
        setState({ status: 'error', error: message(e) });
      }
    })();
    return () => controller.abort();
  }, [attempt]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  const create = useCallback(() => {
    setCreating(true);
    setCreateError(undefined);
    api
      .createAccount(DEFAULT_NAME)
      .then(async (account) => {
        await AsyncStorage.setItem(ACCOUNT_STORAGE_KEY, account.id).catch(() => {});
        setState({ status: 'ready', account, entries: [], nextBeforeId: undefined });
      })
      .catch((e) => setCreateError(message(e)))
      .finally(() => setCreating(false));
  }, []);

  const loadMore = useCallback(() => {
    const current = stateRef.current;
    if (current.status !== 'ready' || current.nextBeforeId === undefined) return;
    const accountId = current.account.id;
    setLoadingMore(true);
    setLoadMoreError(undefined);
    api
      .getLedger(accountId, current.nextBeforeId)
      .then((page) =>
        setState((s) => {
          if (s.status !== 'ready' || s.account.id !== accountId) return s;
          const known = new Set(s.entries.map((e) => e.id));
          return {
            ...s,
            entries: [...s.entries, ...page.entries.filter((e) => !known.has(e.id))],
            nextBeforeId: page.next_before_id ?? undefined,
          };
        }),
      )
      .catch((e) => setLoadMoreError(message(e)))
      .finally(() => setLoadingMore(false));
  }, []);

  /** Shows a new entry and the balance after it, without refetching the whole history. */
  const applyPosted = useCallback((posted: PostedEntry) => {
    setState((s) => {
      if (s.status !== 'ready') return s;
      const { balance, ...entry } = posted;
      // A replayed request returns an entry we may already show.
      const entries = s.entries.some((e) => e.id === entry.id) ? s.entries : [entry, ...s.entries];
      return { ...s, account: { ...s.account, balance }, entries };
    });
  }, []);

  const post = useCallback(
    async (send: (accountId: string, key: string) => Promise<PostedEntry>) => {
      const current = stateRef.current;
      if (current.status !== 'ready') throw new ApiError('Create a wallet first');
      const posted = await send(current.account.id, newIdempotencyKey());
      applyPosted(posted);
      return posted;
    },
    [applyPosted],
  );

  const buy = useCallback(
    (currency: string, amount: string) =>
      post((id, key) => api.buyTokens(id, currency, amount, key)),
    [post],
  );

  const redeem = useCallback(
    async (vendorId: string, tokens: string) => {
      try {
        return await post((id, key) => api.redeemTokens(id, vendorId, tokens, key));
      } catch (e) {
        if (e instanceof ApiError && e.status === 409 && e.message === 'Insufficient balance')
          throw new ApiError('Not enough tokens in your wallet', 409);
        throw e;
      }
    },
    [post],
  );

  const value = useMemo(
    () => ({
      state,
      creating,
      createError,
      create,
      reload,
      loadingMore,
      loadMoreError,
      loadMore,
      buy,
      redeem,
    }),
    [
      state,
      creating,
      createError,
      create,
      reload,
      loadingMore,
      loadMoreError,
      loadMore,
      buy,
      redeem,
    ],
  );
  return <WalletContext.Provider value={value}>{children}</WalletContext.Provider>;
}

export function useWallet(): WalletContextValue {
  const wallet = useContext(WalletContext);
  if (!wallet) throw new Error('useWallet must be used inside <WalletProvider>');
  return wallet;
}
