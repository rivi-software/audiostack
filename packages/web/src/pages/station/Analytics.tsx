import type { PostHogSettings } from '@audiostack/shared';
import { TestButton } from '../../components/TestButton.tsx';
import { useData } from '../../lib/data.tsx';
import { formatAgo, formatCount } from '../../lib/format.ts';
import { StatusBadge } from '../../ui/Badge.tsx';
import { Field, NumberInput, TextInput, Toggle } from '../../ui/Field.tsx';
import { Alert, Card, CardHeader } from '../../ui/misc.tsx';
import { useDraft } from './draft.ts';

export function AnalyticsTab() {
  const { station, draft, update, errors, dirty } = useDraft();
  const { system } = useData();
  const status = system?.posthog[station.id];
  const posthog = draft.posthog;
  const set = (change: Partial<PostHogSettings>) => update((d) => ({ ...d, posthog: { ...d.posthog, ...change } }));

  return (
    <Card>
      <CardHeader
        title="PostHog"
        description="Sends an event when a listener of this station starts and stops. Every station has its own PostHog settings, so each can use its own project."
        actions={
          status ? (
            <StatusBadge tone={!status.enabled ? 'neutral' : status.lastError ? 'warning' : 'good'}>
              {!status.enabled ? 'Off' : status.lastError ? 'Failing' : status.lastSuccessAt ? `Sent ${formatAgo(status.lastSuccessAt)}` : 'On, nothing sent yet'}
            </StatusBadge>
          ) : null
        }
      />
      <div className="space-y-4 p-4">
        <Toggle
          label="Send this station's listener events to PostHog"
          checked={posthog.enabled}
          onChange={(enabled) => set({ enabled })}
          description="Listener statistics in this dashboard work with or without PostHog."
        />
        {status?.enabled && status.lastError ? (
          <Alert tone="warning" title="The last delivery failed">
            {status.lastError} {status.queued > 0 ? `${formatCount(status.queued)} events are waiting and will be retried.` : ''}
          </Alert>
        ) : null}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="PostHog host" hint="https://eu.i.posthog.com or https://us.i.posthog.com, or your own." error={errors['posthog.host']}>
            <TextInput type="url" value={posthog.host} onChange={(host) => set({ host: host.trim() })} placeholder="https://eu.i.posthog.com" />
          </Field>
          <Field label="Project API key" hint='Starts with "phc_". Found in PostHog under Project settings.' error={errors['posthog.apiKey']}>
            <TextInput value={posthog.apiKey} onChange={(apiKey) => set({ apiKey: apiKey.trim() })} mono spellCheck={false} autoComplete="off" placeholder="phc_..." />
          </Field>
        </div>
        <div className="space-y-3 border-t border-line pt-4">
          <Toggle
            label="Send the listener's IP address"
            checked={posthog.sendIp}
            onChange={(sendIp) => set({ sendIp })}
            description='PostHog uses it to add country and city. Turn on "Discard client IP data" in PostHog if you do not want it stored there.'
          />
          <Toggle
            label="New anonymous ID per listener every day"
            checked={posthog.rotateIdsDaily}
            onChange={(rotateIdsDaily) => set({ rotateIdsDaily })}
            description="More private, but returning listeners can no longer be recognised across days."
          />
          <Toggle
            label="Also send station events"
            checked={posthog.operationalEvents}
            onChange={(operationalEvents) => set({ operationalEvents })}
            description="Failovers and studio connects and disconnects, so you can line them up with listener numbers."
          />
        </div>
        <div className="grid gap-4 border-t border-line pt-4 sm:grid-cols-2">
          <Field label="Listener count snapshot every" hint="One event per stream with the current listener count. 0 turns it off." error={errors['posthog.snapshotIntervalMin']}>
            <NumberInput value={posthog.snapshotIntervalMin} onChange={(v) => set({ snapshotIntervalMin: Math.round(v) })} min={0} max={1440} step={1} suffix="min" />
          </Field>
        </div>
        <div className="border-t border-line pt-4">
          <TestButton
            path={`/stations/${station.id}/posthog/test`}
            label="Send test event"
            disabled={dirty || !station.posthog.enabled || !station.posthog.apiKey}
            disabledHint={dirty ? 'Save first. The test uses the saved settings.' : 'Turn PostHog on and enter a key to test.'}
            okText="Sent. Look under Activity in PostHog; it can take a minute to show up."
          />
        </div>
      </div>
    </Card>
  );
}
