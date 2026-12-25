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

import { AbortedError, api, ApiError, newIdempotencyKey, PostedEntry } from './api/client';
import {
  appendedPage,
  applyPosted,
  loadedWallet,
  ReadyWallet,
  refreshedWallet,
  withAlert,
} from './walletState';

/** Where the wallet's account id is kept between launches. */
export const ACCOUNT_STORAGE_KEY = 'token-ninja.account';

const DEFAULT_NAME = 'My wallet';

export type WalletState =
  | { status: 'loading' }
  | { status: 'none' }
  | { status: 'error'; error: string }
  | ReadyWallet;

type WalletContextValue = {
  state: WalletState;
  creating: boolean;
  createError: string | undefined;
  create: () => void;
  reload: () => void;
  /** Fetches the balance and newest history again without a loading state, e.g. after a plan ran. */
  refresh: () => void;
  loadingMore: boolean;
  loadMoreError: string | undefined;
  loadMore: () => void;
  buy: (currency: string, amount: string) => Promise<PostedEntry>;
  redeem: (vendorId: string, tokens: string) => Promise<PostedEntry>;
  /** Sets the low-balance alert, in tokens, or turns it off with null. */
  setAlert: (tokens: string | null) => Promise<void>;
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
        setState(loadedWallet(account, page));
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
        setState(loadedWallet(account, { entries: [], next_before_id: null }));
      })
      .catch((e) => setCreateError(message(e)))
      .finally(() => setCreating(false));
  }, []);

  const loadMore = useCallback(() => {
    const current = stateRef.current;
    if (current.status !== 'ready' || current.nextBeforeId === undefined) return;
    const accountId = current.account.id;
    const cursor = current.nextBeforeId;
    setLoadingMore(true);
    setLoadMoreError(undefined);
    api
      .getLedger(accountId, cursor)
      .then((page) =>
        setState((s) => {
          // A reload or refresh that answered first may have moved the list: appending a page
          // fetched for the old cursor could then leave a gap or repeat entries.
          if (s.status !== 'ready' || s.account.id !== accountId || s.nextBeforeId !== cursor)
            return s;
          return appendedPage(s, page);
        }),
      )
      .catch((e) => setLoadMoreError(message(e)))
      .finally(() => setLoadingMore(false));
  }, []);

  const refreshing = useRef(false);
  const refresh = useCallback(() => {
    const current = stateRef.current;
    if (current.status !== 'ready' || refreshing.current) return;
    const accountId = current.account.id;
    const alertBefore = current.account.low_balance_alert;
    refreshing.current = true;
    Promise.all([api.getAccount(accountId), api.getLedger(accountId)])
      .then(([account, page]) =>
        setState((s) => {
          if (s.status !== 'ready' || s.account.id !== accountId) return s;
          const next = refreshedWallet(s, account, page);
          // An alert saved while this was loading is newer than the one it fetched.
          const alert = s.account.low_balance_alert;
          return alert === alertBefore ? next : withAlert(next, alert);
        }),
      )
      // A failed background refresh keeps what is shown; the next one or a reload tries again.
      .catch(() => {})
      .finally(() => {
        refreshing.current = false;
      });
  }, []);

  /** Shows a new entry and the balance after it, without refetching the whole history. */
  const showPosted = useCallback((posted: PostedEntry, accountId: string) => {
    setState((s) =>
      s.status === 'ready' && s.account.id === accountId ? applyPosted(s, posted) : s,
    );
  }, []);

  const post = useCallback(
    async (send: (accountId: string, key: string) => Promise<PostedEntry>) => {
      const current = stateRef.current;
      if (current.status !== 'ready') throw new ApiError('Create a wallet first');
      const posted = await send(current.account.id, newIdempotencyKey());
      showPosted(posted, current.account.id);
      return posted;
    },
    [showPosted],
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

  const setAlert = useCallback(async (tokens: string | null) => {
    const current = stateRef.current;
    if (current.status !== 'ready') throw new ApiError('Create a wallet first');
    const account = await api.setLowBalanceAlert(current.account.id, tokens);
    setState((s) =>
      s.status === 'ready' && s.account.id === account.id
        ? withAlert(s, account.low_balance_alert)
        : s,
    );
  }, []);

  const value = useMemo(
    () => ({
      state,
      creating,
      createError,
      create,
      reload,
      refresh,
      loadingMore,
      loadMoreError,
      loadMore,
      buy,
      redeem,
      setAlert,
    }),
    [
      state,
      creating,
      createError,
      create,
      reload,
      refresh,
      loadingMore,
      loadMoreError,
      loadMore,
      buy,
      redeem,
      setAlert,
    ],
  );
  return <WalletContext.Provider value={value}>{children}</WalletContext.Provider>;
}

export function useWallet(): WalletContextValue {
  const wallet = useContext(WalletContext);
  if (!wallet) throw new Error('useWallet must be used inside <WalletProvider>');
  return wallet;
}
