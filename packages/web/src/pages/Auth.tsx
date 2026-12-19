import type { SessionInfo } from '@audiostack/shared';
import { useState, type FormEvent } from 'react';
import { api, ApiFailure, errorMessage } from '../lib/api.ts';
import { useDocumentTitle } from '../lib/hooks.ts';
import { Button } from '../ui/Button.tsx';
import { Field, TextInput } from '../ui/Field.tsx';
import { Alert } from '../ui/misc.tsx';

function Shell({ title, lead, children }: { title: string; lead: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-dvh items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center justify-center gap-2 text-lg font-semibold tracking-tight">
          <svg viewBox="0 0 32 32" aria-hidden className="size-7">
            <rect width="32" height="32" rx="7" fill="var(--accent)" />
            <g fill="#fff">
              <rect x="7" y="13" width="3" height="6" rx="1.5" />
              <rect x="12" y="8" width="3" height="16" rx="1.5" />
              <rect x="17" y="11" width="3" height="10" rx="1.5" />
              <rect x="22" y="14" width="3" height="4" rx="1.5" />
            </g>
          </svg>
          AudioStack
        </div>
        <div className="rounded-xl border border-line bg-surface p-6 shadow-card">
          <h1 className="text-lg">{title}</h1>
          <p className="mt-1 text-sm text-ink-3">{lead}</p>
          {children}
        </div>
        <p className="mt-6 text-center text-xs text-ink-3">AudioStack by RIVI Software</p>
      </div>
    </div>
  );
}

/**
 * The installer prints a link that carries the setup code ("?setup=...").
 * Read it once and take it out of the address bar, so it does not linger in
 * the browser history.
 */
function setupCodeFromUrl(): string {
  const url = new URL(window.location.href);
  const code = url.searchParams.get('setup') ?? '';
  if (url.searchParams.has('setup')) {
    url.searchParams.delete('setup');
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  }
  return code;
}

/** First run: create the administrator account. */
export function SetupPage({ codeRequired, onDone }: { codeRequired: boolean; onDone: (session: SessionInfo) => void }) {
  useDocumentTitle('Set up');
  const [setupCode, setSetupCode] = useState(setupCodeFromUrl);
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const problems: Record<string, string> = {};
    if (codeRequired && !setupCode.trim()) problems.setupCode = 'Enter the setup code.';
    if (username.trim().length < 3) problems.username = 'Use at least 3 characters.';
    if (password.length < 10) problems.password = 'Use at least 10 characters.';
    if (repeat !== password) problems.repeat = 'The two passwords are not the same.';
    setFields(problems);
    setError(null);
    if (Object.keys(problems).length > 0) return;
    setBusy(true);
    try {
      const request = { username: username.trim(), password, ...(codeRequired ? { setupCode: setupCode.trim() } : {}) };
      onDone(await api.post<SessionInfo>('/setup', request, { quiet401: true }));
    } catch (cause) {
      if (cause instanceof ApiFailure) setFields(cause.fields);
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Shell title="Create the admin account" lead="This is a new installation. The account you create here can change everything, so pick a strong password.">
      <form onSubmit={submit} className="mt-5 space-y-4" noValidate>
        {error ? <Alert tone="critical">{error}</Alert> : null}
        {codeRequired ? (
          <Field label="Setup code" hint="Shown at the end of the installation. Also stored as SETUP_CODE in the .env file on the server." error={fields.setupCode}>
            <TextInput value={setupCode} onChange={setSetupCode} autoComplete="off" autoCapitalize="characters" spellCheck={false} autoFocus={!setupCode} />
          </Field>
        ) : null}
        <Field label="User name" error={fields.username}>
          <TextInput value={username} onChange={setUsername} autoComplete="username" autoCapitalize="none" spellCheck={false} autoFocus={!codeRequired || !!setupCode} />
        </Field>
        <Field label="Password" hint="At least 10 characters." error={fields.password}>
          <TextInput type="password" value={password} onChange={setPassword} autoComplete="new-password" />
        </Field>
        <Field label="Repeat password" error={fields.repeat}>
          <TextInput type="password" value={repeat} onChange={setRepeat} autoComplete="new-password" />
        </Field>
        <Button type="submit" variant="primary" loading={busy} className="w-full">
          Create account
        </Button>
      </form>
    </Shell>
  );
}

export function LoginPage({ onDone }: { onDone: (session: SessionInfo) => void }) {
  useDocumentTitle('Sign in');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!username.trim() || !password) {
      setError('Enter your user name and password.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      onDone(await api.post<SessionInfo>('/login', { username: username.trim(), password }, { quiet401: true }));
    } catch (cause) {
      setError(cause instanceof ApiFailure && cause.status === 401 ? 'Wrong user name or password.' : errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Shell title="Sign in" lead="Sign in to manage your stations.">
      <form onSubmit={submit} className="mt-5 space-y-4" noValidate>
        {error ? <Alert tone="critical">{error}</Alert> : null}
        <Field label="User name">
          <TextInput value={username} onChange={setUsername} autoComplete="username" autoCapitalize="none" spellCheck={false} autoFocus />
        </Field>
        <Field label="Password">
          <TextInput type="password" value={password} onChange={setPassword} autoComplete="current-password" />
        </Field>
        <Button type="submit" variant="primary" loading={busy} className="w-full">
          Sign in
        </Button>
      </form>
    </Shell>
  );
}
