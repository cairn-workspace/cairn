import type { UserRecord } from '@cairn/shared';
import { QueryClientContext } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { BOOTSTRAP_QUERY_KEY } from '../api/bootstrap-key.js';
import { api } from '../api/client.js';
import { isFixtureMode } from '../api/mode.js';
import { useDesktopLocaleSync } from '../desktop-env.js';
import { safeLocalStorage } from '../safe-storage.js';
import { currentEnDict, hasEnDictLoaded, loadEnDict } from './dict.js';
import {
  applyLocaleLang,
  type Locale,
  localeSyncAction,
  persistLocale,
  readStoredLocale,
  setActiveLocale,
  subscribeLocaleStorage,
} from './locale.js';
import { type TFunc, type TVars, translate } from './translate.js';

interface I18nValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: TFunc;
}

const I18nContext = createContext<I18nValue | null>(null);

export function I18nProvider({
  children,
  initialLocale,
}: {
  children: ReactNode;
  initialLocale?: Locale;
}) {
  const [locale, setLocaleState] = useState<Locale>(
    () => initialLocale ?? readStoredLocale(safeLocalStorage()),
  );
  const [enDict, setEnDict] = useState<Record<string, string>>(() => currentEnDict());
  const explicitLocaleRef = useRef(false);
  const qc = useContext(QueryClientContext);
  setActiveLocale(locale);
  useDesktopLocaleSync(locale);
  useEffect(() => {
    if (locale !== 'en' || hasEnDictLoaded()) return;
    let cancelled = false;
    void loadEnDict()
      .then((loaded) => {
        if (!cancelled) setEnDict(loaded);
      })
      .catch((error) => console.debug('cairn: recoverable operation failed', error));
    return () => {
      cancelled = true;
    };
  }, [locale]);
  const applyLocale = useCallback((next: Locale) => {
    persistLocale(next, safeLocalStorage());
    applyLocaleLang(next);
    setActiveLocale(next);
    setLocaleState(next);
  }, []);
  const setLocale = useCallback(
    (next: Locale) => {
      explicitLocaleRef.current = true;
      if (next === 'en' && !hasEnDictLoaded()) {
        void loadEnDict()
          .then(setEnDict)
          .catch((error) => console.debug('cairn: recoverable operation failed', error));
      }
      applyLocale(next);
      if (qc !== undefined) {
        qc.setQueryData<UserRecord>(['session'], (prev) =>
          prev === undefined ? prev : { ...prev, locale: next },
        );
      }
      void api
        .patch('/api/user/me', { locale: next })
        .catch((error) => console.debug('cairn: recoverable operation failed', error));
    },
    [applyLocale, qc],
  );
  useEffect(() => {
    const search = typeof window === 'undefined' ? '' : (window.location?.search ?? '');
    if (initialLocale !== undefined || isFixtureMode(new URLSearchParams(search))) return;
    let cancelled = false;
    let syncedUserId: string | null = null;
    const syncMe = async (me: UserRecord | undefined) => {
      if (cancelled || me == null || syncedUserId === me.id) return;
      syncedUserId = me.id;
      const client = readStoredLocale(safeLocalStorage());
      if (explicitLocaleRef.current) {
        if (qc !== undefined && me.locale !== client) {
          qc.setQueryData<UserRecord>(['session'], (prev) =>
            prev === undefined ? prev : { ...prev, locale: client },
          );
        }
        return;
      }
      const action = localeSyncAction(me.locale, client);
      if (action === 'adopt' && me.locale != null) applyLocale(me.locale);
      if (action === 'seed' && client !== 'zh') {
        await api.patch('/api/user/me', { locale: client });
      }
    };
    const fetchFallbackSession = async () => {
      const me = (await api.get('/api/user/me')) as UserRecord;
      await syncMe(me);
    };
    if (qc === undefined) {
      void fetchFallbackSession().catch((error) =>
        console.debug('cairn: recoverable operation failed', error),
      );
      return () => {
        cancelled = true;
      };
    }
    const existing = qc.getQueryData<UserRecord>(['session']);
    if (existing !== undefined) {
      void syncMe(existing).catch((error) =>
        console.debug('cairn: recoverable operation failed', error),
      );
    }
    const unsubscribe = qc.getQueryCache().subscribe((event) => {
      if (event.query.queryKey[0] !== 'session') return;
      const data = event.query.state.data as UserRecord | undefined;
      if (data !== undefined) {
        void syncMe(data).catch((error) =>
          console.debug('cairn: recoverable operation failed', error),
        );
      }
    });
    queueMicrotask(() => {
      if (cancelled || syncedUserId !== null) return;
      if (
        qc.getQueryData(['session']) === undefined &&
        qc.isFetching({ queryKey: BOOTSTRAP_QUERY_KEY }) === 0 &&
        qc.isFetching({ queryKey: ['session'] }) === 0
      ) {
        void qc
          .ensureQueryData({
            queryKey: ['session'],
            queryFn: (): Promise<UserRecord> => api.get('/api/user/me'),
            staleTime: 60_000,
          })
          .then((me) => syncMe(me))
          .catch((error) => console.debug('cairn: recoverable operation failed', error));
      }
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [applyLocale, initialLocale, qc]);
  useEffect(() => {
    if (initialLocale !== undefined || typeof window === 'undefined') return;
    return subscribeLocaleStorage(
      (next) => {
        applyLocaleLang(next);
        setActiveLocale(next);
        setLocaleState(next);
      },
      window,
      safeLocalStorage(),
    );
  }, [initialLocale]);
  const t = useMemo<TFunc>(
    () => (source: string, vars?: TVars) =>
      translate(locale, hasEnDictLoaded() ? currentEnDict() : enDict, source, vars),
    [locale, enDict],
  );
  const value = useMemo(() => ({ locale, setLocale, t }), [locale, setLocale, t]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nValue {
  const value = useContext(I18nContext);
  if (value == null) throw new Error('useI18n() must be used inside <I18nProvider>');
  return value;
}
