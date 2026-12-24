import { lazy, Suspense, useEffect } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { LoginModal } from './components/auth/LoginModal';
import { useAuthStore } from './store/useAuthStore';
import { useMediaSession } from './hooks/useMediaSession';
import { queryClient } from './api/queryClient';
import { useShareNavigationStore, readPendingDestination } from './store/useShareNavigationStore';
import { SHARE_LINKS_ENABLED } from './utils/shareLinks';
import { setUnauthorizedHandler } from './api/client';
import styles from './App.module.css';

const Desktop = lazy(() => import('./Desktop'));

function Loading() {
  return (
    <div className={styles.authGate}>
      <div role="status" className={styles.authGateSpinner} aria-label="Загрузка Puuk" />
    </div>
  );
}

function AppContent() {
  const share = useShareNavigationStore();
  const token = useAuthStore((state) => state.token);
  const sessionError = useAuthStore((state) => state.error);
  const checkAuth = useAuthStore((state) => state.checkAuth);
  const user = useAuthStore((state) => state.user);
  const isAuthChecked = useAuthStore((state) => state.isAuthChecked);

  useMediaSession();

  useEffect(() => {
    if (!SHARE_LINKS_ENABLED) return;
    useShareNavigationStore.getState().initFromLocation();
    const pop = () => useShareNavigationStore.getState().handlePopState();
    window.addEventListener('popstate', pop);
    return () => window.removeEventListener('popstate', pop);
  }, []);

  useEffect(() => {
    if (!SHARE_LINKS_ENABLED || !isAuthChecked || !user || !token) return;
    const state = useShareNavigationStore.getState();
    if (!state.currentTarget && state.pendingDestination) {
      const pending = readPendingDestination();
      if (!pending) {
        state.clearPendingDestination();
        return;
      }
      state.navigateToTarget({ type: pending.type, id: pending.id }, { replace: true });
    } else if (state.currentTarget && !state.resolvedEntity && !state.error) {
      void state.resolveCurrentTarget();
    }
  }, [user, token, isAuthChecked, share.generation]);

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

  useEffect(() => {
    setUnauthorizedHandler(() => useAuthStore.getState().logout());
    return () => setUnauthorizedHandler(null);
  }, []);

  if (!isAuthChecked) return <Loading />;

  if (!user) {
    return (
      <div className={styles.authGate}>
        {token && sessionError ? (
          <div role="alert">
            <p>Не удалось проверить сессию</p>
            <button type="button" onClick={() => void checkAuth()}>
              Повторить
            </button>
          </div>
        ) : (
          <LoginModal
            mandatory
            onCancelDestination={
              SHARE_LINKS_ENABLED && share.currentTarget
                ? () => {
                    useAuthStore.getState().logout();
                    share.cancelNavigation();
                  }
                : undefined
            }
          />
        )}
      </div>
    );
  }

  return (
    <Suspense fallback={<Loading />}>
      <Desktop key={user.id} user={user} />
    </Suspense>
  );
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AppContent />
    </QueryClientProvider>
  );
}

export default App;
