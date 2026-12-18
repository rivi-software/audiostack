import { SettingsSchema, type Settings, type TestResult, type User } from '@audiostack/shared';
import { useEffect, useMemo, useState } from 'react';
import { useLocation } from 'wouter';
import { api, ApiFailure, errorMessage } from '../lib/api.ts';
import { useData, useSession } from '../lib/data.tsx';
import { formatAgo, formatCount, formatDateTime } from '../lib/format.ts';
import { useDocumentTitle, useQuery } from '../lib/hooks.ts';
import { fieldErrors } from '../lib/validation.ts';
import { StatusBadge } from '../ui/Badge.tsx';
import { Button, IconButton } from '../ui/Button.tsx';
import { ConfirmDialog, Dialog } from '../ui/Dialog.tsx';
import { Field, NumberInput, TextInput, Toggle } from '../ui/Field.tsx';
import { IconGlobe, IconKey, IconListeners, IconSend, IconTrash, IconUserPlus, IconUsers, IconWarning } from '../ui/icons.ts';
import { Alert, Card, CardHeader, PageHeader, SaveBar, Spinner } from '../ui/misc.tsx';
import { TabPanel, Tabs, type TabItem } from '../ui/Tabs.tsx';
import { useToast } from '../ui/Toast.tsx';

type SettingsTab = 'general' | 'analytics' | 'alerts' | 'users';
const TAB_IDS: SettingsTab[] = ['general', 'analytics', 'alerts', 'users'];
const TAB_PREFIX: Record<SettingsTab, string[]> = { general: ['publicStreamUrl', 'srtHost'], analytics: ['analytics', 'posthog'], alerts: ['alerts'], users: [] };

function validate(settings: Settings): Record<string, string> {
  const result = SettingsSchema.safeParse(settings);
  if (result.success) return {};
  return fieldErrors(result.error.issues);
}

function countErrors(errors: Record<string, string>, tab: SettingsTab): number {
  return Object.keys(errors).filter((path) => TAB_PREFIX[tab].some((prefix) => path === prefix || path.startsWith(`${prefix}.`))).length;
}

/** A "send a test" button with its result shown next to it. */
function TestButton({ path, label, disabled, disabledHint, okText }: { path: string; label: string; disabled: boolean; disabledHint: string; okText: string }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<TestResult | null>(null);
  const run = async () => {
    setBusy(true);
    setResult(null);
    try {
      setResult(await api.post<TestResult>(path));
    } catch (cause) {
      setResult({ ok: false, error: errorMessage(cause) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <Button icon={<IconSend />} onClick={() => void run()} loading={busy} disabled={disabled}>
        {label}
      </Button>
      <span role="status" className="min-w-0 text-[13px]">
        {disabled ? (
          <span className="text-ink-3">{disabledHint}</span>
        ) : result ? (
          result.ok ? (
            <StatusBadge tone="good">{okText}</StatusBadge>
          ) : (
            <span className="inline-flex items-start gap-1 text-critical-ink">
              <IconWarning aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span className="break-words">Failed: {result.error ?? 'no details'}</span>
            </span>
          )
        ) : null}
      </span>
    </div>
  );
}

function UsersSection() {
  const { session } = useSession();
  const toast = useToast();
  const users = useQuery((signal) => api.get<User[]>('/users', { signal }), []);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<User | null>(null);
  const [changing, setChanging] = useState<User | null>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);

  const reset = () => {
    setUsername('');
    setPassword('');
    setFields({});
    setFormError(null);
    setBusy(false);
  };
  const closeAll = () => {
    setAdding(false);
    setChanging(null);
    reset();
  };

  const checkPassword = (): boolean => {
    if (password.length < 8) {
      setFields({ password: 'Use at least 8 characters.' });
      return false;
    }
    return true;
  };

  const add = async () => {
    if (username.trim().length < 2) {
      setFields({ username: 'Enter a user name.' });
      return;
    }
    if (!checkPassword()) return;
    setBusy(true);
    setFormError(null);
    try {
      const user = await api.post<User>('/users', { username: username.trim(), password });
      toast({ tone: 'good', title: `${user.username} can now sign in` });
      closeAll();
      void users.reload();
    } catch (cause) {
      if (cause instanceof ApiFailure) setFields(cause.fields);
      setFormError(errorMessage(cause));
      setBusy(false);
    }
  };

  const changePassword = async () => {
    if (!changing || !checkPassword()) return;
    setBusy(true);
    setFormError(null);
    try {
      await api.put(`/users/${changing.id}/password`, { password });
      toast({ tone: 'good', title: `Password changed for ${changing.username}` });
      closeAll();
    } catch (cause) {
      if (cause instanceof ApiFailure) setFields(cause.fields);
      setFormError(errorMessage(cause));
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!removing) return;
    try {
      await api.del(`/users/${removing.id}`);
      toast({ tone: 'good', title: `${removing.username} removed` });
      setRemoving(null);
      void users.reload();
    } catch (cause) {
      toast({ tone: 'critical', title: 'Could not remove the user', body: errorMessage(cause) });
    }
  };

  const list = users.data ?? [];

  return (
    <Card>
      <CardHeader
        icon={<IconUsers />}
        title="Users"
        description="Everyone here can change every station and setting."
        actions={
          <Button size="sm" icon={<IconUserPlus />} onClick={() => setAdding(true)}>
            Add user
          </Button>
        }
      />
      {users.error && !users.data ? (
        <div className="p-4">
          <Alert tone="critical">{users.error}</Alert>
        </div>
      ) : users.loading ? (
        <Spinner />
      ) : (
        <ul className="divide-y divide-line">
          {list.map((user) => {
            const self = user.id === session.user?.id;
            return (
              <li key={user.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-ink">
                    {user.username} {self ? <span className="font-normal text-ink-3">(you)</span> : null}
                  </p>
                  <p className="text-[13px] text-ink-3">Added {formatDateTime(user.createdAt)}</p>
                </div>
                <Button size="sm" icon={<IconKey />} onClick={() => setChanging(user)}>
                  Change password
                </Button>
                <IconButton
                  label={self ? 'You cannot remove your own account' : list.length <= 1 ? 'The last user cannot be removed' : `Remove ${user.username}`}
                  size="sm"
                  disabled={self || list.length <= 1}
                  onClick={() => setRemoving(user)}
                >
                  <IconTrash />
                </IconButton>
              </li>
            );
          })}
        </ul>
      )}

      <Dialog
        open={adding}
        onClose={closeAll}
        title="Add user"
        onSubmit={add}
        footer={
          <>
            <Button onClick={closeAll} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={busy}>
              Add user
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          {formError && Object.keys(fields).length === 0 ? <Alert tone="critical">{formError}</Alert> : null}
          <Field label="User name" error={fields.username}>
            <TextInput value={username} onChange={setUsername} autoComplete="off" autoCapitalize="none" spellCheck={false} autoFocus />
          </Field>
          <Field label="Password" hint="At least 8 characters. Tell the new user to change it." error={fields.password}>
            <TextInput type="password" value={password} onChange={setPassword} autoComplete="new-password" />
          </Field>
        </div>
      </Dialog>

      <Dialog
        open={changing !== null}
        onClose={closeAll}
        title={`Change password for ${changing?.username ?? ''}`}
        onSubmit={changePassword}
        footer={
          <>
            <Button onClick={closeAll} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={busy}>
              Change password
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          {formError && Object.keys(fields).length === 0 ? <Alert tone="critical">{formError}</Alert> : null}
          <Field label="New password" hint="At least 8 characters." error={fields.password}>
            <TextInput type="password" value={password} onChange={setPassword} autoComplete="new-password" autoFocus />
          </Field>
        </div>
      </Dialog>

      <ConfirmDialog open={removing !== null} onClose={() => setRemoving(null)} onConfirm={remove} title={`Remove ${removing?.username ?? ''}?`} confirmLabel="Remove user" danger>
        <p>This user is signed out and can no longer sign in.</p>
      </ConfirmDialog>
    </Card>
  );
}

export function SettingsPage({ tab }: { tab?: string }) {
  useDocumentTitle('Settings');
  const { system, reloadSystem } = useData();
  const toast = useToast();
  const [, navigate] = useLocation();
  const active = TAB_IDS.includes(tab as SettingsTab) ? (tab as SettingsTab) : 'general';

  const query = useQuery((signal) => api.get<Settings>('/settings', { signal }), []);
  const [saved, setSaved] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [saving, setSaving] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    if (query.data && saved === null) {
      setSaved(query.data);
      setDraft(query.data);
    }
  }, [query.data, saved]);

  const dirty = saved !== null && draft !== null && JSON.stringify(saved) !== JSON.stringify(draft);
  const clientErrors = useMemo(() => (showErrors && draft ? validate(draft) : {}), [draft, showErrors]);
  const errors = { ...serverErrors, ...clientErrors };

  useEffect(() => {
    if (!dirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [dirty]);

  const goTab = (next: SettingsTab) => navigate(`/settings/${next}`, { replace: true });

  const tabs: TabItem<SettingsTab>[] = [
    { id: 'general', label: 'Addresses', icon: <IconGlobe />, errors: countErrors(errors, 'general') },
    { id: 'analytics', label: 'Analytics', icon: <IconListeners />, errors: countErrors(errors, 'analytics') },
    { id: 'alerts', label: 'Alerts', icon: <IconSend />, errors: countErrors(errors, 'alerts') },
    { id: 'users', label: 'Users', icon: <IconUsers /> },
  ];

  if (query.error && !draft) {
    return (
      <>
        <PageHeader title="Settings" />
        <Alert tone="critical" title="Could not load the settings">
          {query.error}
        </Alert>
      </>
    );
  }
  if (!draft || !saved) {
    return (
      <>
        <PageHeader title="Settings" />
        <Spinner />
      </>
    );
  }

  const set = (change: (settings: Settings) => Settings) => {
    setDraft((current) => (current ? change(current) : current));
    setServerErrors({});
  };

  const save = async () => {
    const problems = validate(draft);
    if (Object.keys(problems).length > 0) {
      setShowErrors(true);
      const target = TAB_IDS.find((id) => countErrors(problems, id) > 0);
      if (target && countErrors(problems, active) === 0) goTab(target);
      toast({ tone: 'warning', title: 'Not saved', body: 'Some fields need attention. They are marked on the page.' });
      return;
    }
    setSaving(true);
    try {
      const result = await api.put<Settings>('/settings', draft);
      setSaved(result);
      setDraft(result);
      setShowErrors(false);
      setServerErrors({});
      void reloadSystem();
      toast({ tone: 'good', title: 'Settings saved', body: 'They are in use from now on. Nothing on air was interrupted.' });
    } catch (cause) {
      if (cause instanceof ApiFailure && Object.keys(cause.fields).length > 0) {
        setServerErrors(cause.fields);
        toast({ tone: 'warning', title: 'Not saved', body: 'Some fields need attention. They are marked on the page.' });
      } else {
        toast({ tone: 'critical', title: 'Could not save', body: errorMessage(cause) });
      }
    } finally {
      setSaving(false);
    }
  };

  const posthog = system?.posthog;

  return (
    <>
      <PageHeader title="Settings" description="These apply to the whole installation, not to one station." />
      <div className="mb-4 border-b border-line">
        <Tabs tabs={tabs} value={active} onChange={goTab} label="Settings sections" />
      </div>

      <TabPanel id={active} className="space-y-4">
        {active === 'general' ? (
          <Card>
            <CardHeader icon={<IconGlobe />} title="Public addresses" description="Used to show the right addresses in this dashboard. They do not change how the server listens." />
            <div className="space-y-4 p-4">
              <Field
                label="Stream address"
                hint="The address listeners use, for example https://stream.example.com. Listen links are built from it. Leave empty to use the address of this dashboard."
                error={errors.publicStreamUrl}
              >
                <TextInput type="url" value={draft.publicStreamUrl} onChange={(publicStreamUrl) => set((s) => ({ ...s, publicStreamUrl: publicStreamUrl.trim() }))} placeholder="https://stream.example.com" />
              </Field>
              <Field label="SRT host" hint="Host name or IP address the studios connect to, for example stream.example.com. Shown in the connection details of every input." error={errors.srtHost}>
                <TextInput value={draft.srtHost} onChange={(srtHost) => set((s) => ({ ...s, srtHost: srtHost.trim() }))} placeholder="stream.example.com" autoCapitalize="none" spellCheck={false} />
              </Field>
              {system ? (
                <p className="rounded-md bg-sunken px-3 py-2 text-[13px] text-ink-2">
                  SRT ports open on this server: UDP <span className="nums font-medium text-ink">{system.srtPorts.min}</span> to <span className="nums font-medium text-ink">{system.srtPorts.max}</span> (
                  {formatCount(system.usedSrtPorts.length)} in use). The range is set in the server configuration and must be open in the firewall.
                </p>
              ) : null}
            </div>
          </Card>
        ) : null}

        {active === 'analytics' ? (
          <>
            <Card>
              <CardHeader icon={<IconListeners />} title="Listener measurement" description="The dashboard asks Icecast and the HLS server who is connected, and builds sessions from that." />
              <div className="grid gap-4 p-4 sm:grid-cols-3">
                <Field label="Check every" hint="How often listeners are counted." error={errors['analytics.pollIntervalSec']}>
                  <NumberInput value={draft.analytics.pollIntervalSec} onChange={(v) => set((s) => ({ ...s, analytics: { ...s.analytics, pollIntervalSec: Math.round(v) } }))} min={5} max={120} step={1} suffix="s" />
                </Field>
                <Field label="Ignore sessions shorter than" hint="Filters out pre-loaders and crawlers." error={errors['analytics.minSessionSec']}>
                  <NumberInput value={draft.analytics.minSessionSec} onChange={(v) => set((s) => ({ ...s, analytics: { ...s.analytics, minSessionSec: Math.round(v) } }))} min={0} max={120} step={1} suffix="s" />
                </Field>
                <Field label="Keep history for" hint="Older sessions are deleted from this server." error={errors['analytics.retentionDays']}>
                  <NumberInput value={draft.analytics.retentionDays} onChange={(v) => set((s) => ({ ...s, analytics: { ...s.analytics, retentionDays: Math.round(v) } }))} min={1} max={3650} step={1} suffix="days" />
                </Field>
              </div>
            </Card>

            <Card>
              <CardHeader
                title="PostHog"
                description="Sends an event when a listener starts and stops, so you can analyse audience, players and countries in PostHog."
                actions={
                  posthog ? (
                    <StatusBadge tone={!posthog.enabled ? 'neutral' : posthog.lastError ? 'warning' : 'good'}>
                      {!posthog.enabled ? 'Off' : posthog.lastError ? 'Failing' : posthog.lastSuccessAt ? `Sent ${formatAgo(posthog.lastSuccessAt)}` : 'On, nothing sent yet'}
                    </StatusBadge>
                  ) : null
                }
              />
              <div className="space-y-4 p-4">
                <Toggle
                  label="Send listener events to PostHog"
                  checked={draft.posthog.enabled}
                  onChange={(enabled) => set((s) => ({ ...s, posthog: { ...s.posthog, enabled } }))}
                  description="Listener statistics in this dashboard work with or without PostHog."
                />
                {posthog?.enabled && posthog.lastError ? (
                  <Alert tone="warning" title="The last delivery failed">
                    {posthog.lastError} {posthog.queued > 0 ? `${formatCount(posthog.queued)} events are waiting and will be retried.` : ''}
                  </Alert>
                ) : null}
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="PostHog host" hint="https://eu.i.posthog.com or https://us.i.posthog.com, or your own." error={errors['posthog.host']}>
                    <TextInput type="url" value={draft.posthog.host} onChange={(host) => set((s) => ({ ...s, posthog: { ...s.posthog, host: host.trim() } }))} placeholder="https://eu.i.posthog.com" />
                  </Field>
                  <Field label="Project API key" hint='Starts with "phc_". Found in PostHog under Project settings.' error={errors['posthog.apiKey']}>
                    <TextInput value={draft.posthog.apiKey} onChange={(apiKey) => set((s) => ({ ...s, posthog: { ...s.posthog, apiKey: apiKey.trim() } }))} mono spellCheck={false} autoComplete="off" placeholder="phc_..." />
                  </Field>
                </div>
                <div className="space-y-3 border-t border-line pt-4">
                  <Toggle
                    label="Send the listener's IP address"
                    checked={draft.posthog.sendIp}
                    onChange={(sendIp) => set((s) => ({ ...s, posthog: { ...s.posthog, sendIp } }))}
                    description='PostHog uses it to add country and city. Turn on "Discard client IP data" in PostHog if you do not want it stored there.'
                  />
                  <Toggle
                    label="New anonymous ID per listener every day"
                    checked={draft.posthog.rotateIdsDaily}
                    onChange={(rotateIdsDaily) => set((s) => ({ ...s, posthog: { ...s.posthog, rotateIdsDaily } }))}
                    description="More private, but returning listeners can no longer be recognised across days."
                  />
                  <Toggle
                    label="Also send station events"
                    checked={draft.posthog.operationalEvents}
                    onChange={(operationalEvents) => set((s) => ({ ...s, posthog: { ...s.posthog, operationalEvents } }))}
                    description="Failovers and studio connects and disconnects, so you can line them up with listener numbers."
                  />
                </div>
                <div className="grid gap-4 border-t border-line pt-4 sm:grid-cols-2">
                  <Field label="Listener count snapshot every" hint="One event per stream with the current listener count. 0 turns it off." error={errors['posthog.snapshotIntervalMin']}>
                    <NumberInput
                      value={draft.posthog.snapshotIntervalMin}
                      onChange={(v) => set((s) => ({ ...s, posthog: { ...s.posthog, snapshotIntervalMin: Math.round(v) } }))}
                      min={0}
                      max={1440}
                      step={1}
                      suffix="min"
                    />
                  </Field>
                </div>
                <div className="border-t border-line pt-4">
                  <TestButton
                    path="/settings/posthog/test"
                    label="Send test event"
                    disabled={dirty || !saved.posthog.enabled || !saved.posthog.apiKey}
                    disabledHint={dirty ? 'Save first. The test uses the saved settings.' : 'Turn PostHog on and enter a key to test.'}
                    okText="Sent. Look under Activity in PostHog; it can take a minute to show up."
                  />
                </div>
              </div>
            </Card>
          </>
        ) : null}

        {active === 'alerts' ? (
          <Card>
            <CardHeader icon={<IconSend />} title="Alert webhook" description="Get a message when a station fails over to the emergency file, loses a studio, or recovers." />
            <div className="space-y-4 p-4">
              <Field
                label="Webhook address"
                hint="Receives a JSON POST for every warning and error event. Works with any service that accepts webhooks. Leave empty to turn alerts off."
                error={errors['alerts.webhookUrl']}
              >
                <TextInput type="url" value={draft.alerts.webhookUrl} onChange={(webhookUrl) => set((s) => ({ ...s, alerts: { ...s.alerts, webhookUrl: webhookUrl.trim() } }))} placeholder="https://" />
              </Field>
              <TestButton
                path="/settings/webhook/test"
                label="Send test alert"
                disabled={dirty || !saved.alerts.webhookUrl}
                disabledHint={dirty ? 'Save first. The test uses the saved address.' : 'Enter a webhook address to test.'}
                okText="Delivered."
              />
            </div>
          </Card>
        ) : null}

        {active === 'users' ? <UsersSection /> : null}
      </TabPanel>

      <SaveBar
        dirty={dirty}
        saving={saving}
        onSave={() => void save()}
        onDiscard={() => {
          setDraft(saved);
          setShowErrors(false);
          setServerErrors({});
        }}
        problems={Object.keys(errors).length}
        note="Settings apply at once. Nothing on air is interrupted."
      />
    </>
  );
}
