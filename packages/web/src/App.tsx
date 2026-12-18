import type { SessionInfo } from '@audiostack/shared';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Route, Switch } from 'wouter';
import { Layout } from './components/Layout.tsx';
import { api, errorMessage, onUnauthorized } from './lib/api.ts';
import { DataProvider, SessionContext } from './lib/data.tsx';
import { LiveProvider } from './lib/live.tsx';
import { LoginPage, SetupPage } from './pages/Auth.tsx';
import { EventsPage } from './pages/Events.tsx';
import { ListenersPage } from './pages/Listeners.tsx';
import { OverviewPage } from './pages/Overview.tsx';
import { SettingsPage } from './pages/Settings.tsx';
import { StationPage } from './pages/Station.tsx';
import { Button } from './ui/Button.tsx';
import { IconOffline } from './ui/icons.ts';
import { EmptyState, Spinner } from './ui/misc.tsx';
import { ToastProvider } from './ui/Toast.tsx';

function NotFound() {
  return (
    <EmptyState title="Page not found" action={<a className="text-accent-ink underline" href="/">Go to the overview</a>}>
      This address does not exist in the dashboard.
    </EmptyState>
  );
}

export function App() {
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);

  const loadSession = useCallback(async () => {
    setBootError(null);
    try {
      setSession(await api.get<SessionInfo>('/session', { quiet401: true }));
    } catch (cause) {
      setBootError(errorMessage(cause));
    }
  }, []);

  useEffect(() => {
    void loadSession();
  }, [loadSession]);

  const signedOut = useCallback(() => setSession((current) => (current ? { ...current, user: null } : current)), []);
  useEffect(() => onUnauthorized(signedOut), [signedOut]);

  const logout = useCallback(async () => {
    try {
      await api.post('/logout');
    } catch {
      // Signing out locally is still the right thing to show.
    }
    signedOut();
  }, [signedOut]);

  const sessionValue = useMemo(() => (session ? { session, setSession, logout } : null), [session, logout]);

  if (!session) {
    return (
      <div className="flex min-h-dvh items-center justify-center">
        {bootError ? (
          <EmptyState icon={<IconOffline />} title="Cannot reach the controller" action={<Button onClick={() => void loadSession()}>Try again</Button>}>
            {bootError}
          </EmptyState>
        ) : (
          <Spinner />
        )}
      </div>
    );
  }
  if (session.setupRequired) return <SetupPage codeRequired={session.setupCodeRequired} onDone={setSession} />;
  if (!session.user || !sessionValue) return <LoginPage onDone={setSession} />;

  return (
    <SessionContext.Provider value={sessionValue}>
      <ToastProvider>
        <LiveProvider onUnauthorized={signedOut}>
          <DataProvider>
            <Layout>
              <Switch>
                <Route path="/" component={OverviewPage} />
                <Route path="/stations/:id/:tab?">{(params) => <StationPage key={params.id} id={params.id} tab={params.tab} />}</Route>
                <Route path="/listeners" component={ListenersPage} />
                <Route path="/events" component={EventsPage} />
                <Route path="/settings/:tab?">{(params) => <SettingsPage tab={params.tab} />}</Route>
                <Route component={NotFound} />
              </Switch>
            </Layout>
          </DataProvider>
        </LiveProvider>
      </ToastProvider>
    </SessionContext.Provider>
  );
}
