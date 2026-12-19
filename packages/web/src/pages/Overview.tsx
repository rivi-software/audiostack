import { slugify, type Station } from '@audiostack/shared';
import { useState } from 'react';
import { Link, useLocation } from 'wouter';
import { LevelMeter } from '../components/LevelMeter.tsx';
import { api, ApiFailure, errorMessage } from '../lib/api.ts';
import { cx } from '../lib/cx.ts';
import { useData } from '../lib/data.tsx';
import { formatAgo, formatCount, plural } from '../lib/format.ts';
import { useDocumentTitle } from '../lib/hooks.ts';
import { useLive } from '../lib/live.tsx';
import { stationOrder, stationState, type Tone } from '../lib/state.ts';
import { StatusBadge } from '../ui/Badge.tsx';
import { Button } from '../ui/Button.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { Field, TextInput } from '../ui/Field.tsx';
import { IconListeners, IconPlus, IconStation, IconWarning } from '../ui/icons.ts';
import { Alert, Card, EmptyState, PageHeader, Spinner, StatTile } from '../ui/misc.tsx';
import { useToast } from '../ui/Toast.tsx';

const EDGE: Record<Tone, string> = {
  good: 'border-l-good',
  warning: 'border-l-warning',
  critical: 'border-l-critical',
  neutral: 'border-l-line-strong',
  info: 'border-l-accent',
};

function StationCard({ station }: { station: Station }) {
  const { snapshot, connection } = useLive();
  const runtime = snapshot?.stations[station.id] ?? null;
  const state = stationState(station, runtime, snapshot?.engineOk ?? true, snapshot !== null);
  const live = runtime?.live ?? null;
  const listeners = snapshot?.listeners[station.id]?.total ?? 0;
  const enabledInputs = station.inputs.filter((input) => input.enabled);

  return (
    <Card as="article" className={cx('relative border-l-4 transition-colors hover:border-line-strong', EDGE[state.tone])}>
      <div className="flex flex-col gap-3 p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="truncate text-[15px]">
              {/* The whole card is the link target; the heading carries its name. */}
              <Link href={`/stations/${station.id}`} className="after:absolute after:inset-0 after:rounded-lg">
                {station.name}
              </Link>
            </h3>
            <p className="truncate text-[13px] text-ink-3">
              /{station.slug} · {plural(station.streams.filter((s) => s.enabled).length, 'stream')}
            </p>
          </div>
          <span className="inline-flex shrink-0 items-center gap-1 text-sm text-ink-2" title={station.maxListeners > 0 ? 'Listeners right now, and the most this station takes' : 'Listeners right now'}>
            <IconListeners aria-hidden className="size-4 text-ink-3" />
            <span className="nums font-semibold text-ink">{formatCount(listeners)}</span>
            {station.maxListeners > 0 ? (
              <span className="nums">
                <span aria-hidden>/ </span>
                <span className="sr-only">of </span>
                {formatCount(station.maxListeners)}
              </span>
            ) : null}
            <span className="sr-only">listeners</span>
          </span>
        </div>

        <div>
          <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
          <p className="mt-1.5 line-clamp-2 text-[13px] text-ink-2">{state.detail}</p>
          {state.notice ? (
            <p className="mt-1 flex items-start gap-1 text-[13px] text-ink-2">
              <IconWarning aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning-ink" />
              {state.notice}
            </p>
          ) : null}
        </div>

        {station.enabled ? (
          <LevelMeter
            label={`${station.name} program`}
            rms={live?.program.rms ?? null}
            peak={live?.program.peak ?? null}
            thresholdDb={station.silence.enabled ? station.silence.thresholdDb : undefined}
            size="sm"
            stale={connection === 'lost'}
          />
        ) : null}

        <ul className="flex flex-wrap gap-1.5">
          {enabledInputs.map((input) => {
            const status = live?.inputs.find((i) => i.id === input.id);
            const tone: Tone = !status ? 'neutral' : !status.connected ? 'critical' : status.silent ? 'warning' : 'good';
            const text = !status ? 'no data' : !status.connected ? 'not connected' : status.silent ? 'silent' : 'connected';
            return (
              <li key={input.id}>
                <StatusBadge tone={tone} size="sm">
                  {input.name}: {text}
                </StatusBadge>
              </li>
            );
          })}
          {station.fallback === null ? (
            <li>
              <StatusBadge tone="critical" size="sm">
                No emergency file
              </StatusBadge>
            </li>
          ) : null}
        </ul>
      </div>
    </Card>
  );
}

function NewStationDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { upsertStation, reloadSystem } = useData();
  const [, navigate] = useLocation();
  const toast = useToast();
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugEdited, setSlugEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});

  const close = () => {
    setName('');
    setSlug('');
    setSlugEdited(false);
    setError(null);
    setFields({});
    onClose();
  };

  const submit = async () => {
    if (!name.trim()) {
      setFields({ name: 'Enter a name.' });
      return;
    }
    setBusy(true);
    setError(null);
    setFields({});
    try {
      const station = await api.post<Station>('/stations', { name: name.trim(), slug: slug || undefined });
      upsertStation(station);
      void reloadSystem();
      toast({ tone: 'good', title: `${station.name} created`, body: 'It starts with one SRT input and a set of default streams.' });
      close();
      navigate(`/stations/${station.id}/inputs`);
    } catch (cause) {
      if (cause instanceof ApiFailure) setFields(cause.fields);
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={close}
      title="New station"
      onSubmit={submit}
      footer={
        <>
          <Button onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={busy}>
            Create station
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {error && Object.keys(fields).length === 0 ? <Alert tone="critical">{error}</Alert> : null}
        <Field label="Name" hint="Shown to listeners in their player." error={fields.name}>
          <TextInput
            value={name}
            onChange={(value) => {
              setName(value);
              if (!slugEdited) setSlug(slugify(value));
            }}
            maxLength={80}
            autoFocus
          />
        </Field>
        <Field label="Short name" hint={`Used in addresses, for example /${slug || 'station'}.mp3. Lowercase letters, digits and dashes.`} error={fields.slug}>
          <TextInput
            value={slug}
            onChange={(value) => {
              setSlug(value.toLowerCase());
              setSlugEdited(true);
            }}
            maxLength={40}
            mono
            spellCheck={false}
            autoCapitalize="none"
          />
        </Field>
      </div>
    </Dialog>
  );
}

function HealthRow({ name, tone, label, detail }: { name: string; tone: Tone; label: string; detail?: string | null }) {
  return (
    <li className="flex items-center justify-between gap-3 py-1.5">
      <span className="text-sm text-ink-2">{name}</span>
      <span className="flex min-w-0 items-center gap-2">
        {detail ? <span className="hidden truncate text-[13px] text-ink-3 sm:inline">{detail}</span> : null}
        <StatusBadge tone={tone} size="sm">
          {label}
        </StatusBadge>
      </span>
    </li>
  );
}

export function OverviewPage() {
  useDocumentTitle('Overview');
  const { stations, stationsLoading, stationsError, system } = useData();
  const { snapshot } = useLive();
  const [creating, setCreating] = useState(false);

  const ordered = stationOrder(stations);
  const totalListeners = Object.values(snapshot?.listeners ?? {}).reduce((sum, entry) => sum + entry.total, 0);
  const enabled = ordered.filter((s) => s.enabled);
  const states = enabled.map((s) => stationState(s, snapshot?.stations[s.id] ?? null, snapshot?.engineOk ?? true, snapshot !== null));
  const onStudio = states.filter((s) => s.condition === 'studio' || s.condition === 'backup').length;
  const onEmergency = states.filter((s) => s.condition === 'emergency').length;
  const inTrouble = states.filter((s) => s.tone === 'critical').length;

  const engineOk = snapshot?.engineOk ?? system?.engine.ok ?? null;
  const icecastOk = snapshot?.icecastOk ?? system?.icecast.ok ?? null;
  // PostHog is set per station: this row sums up the stations that send to it.
  const posthog = system ? stations.flatMap((s) => (system.posthog[s.id]?.enabled ? [{ station: s, ...system.posthog[s.id]! }] : [])) : null;
  const posthogFailing = posthog?.filter((p) => p.lastError) ?? [];
  const posthogLastSent = posthog?.map((p) => p.lastSuccessAt ?? '').sort().at(-1) || null;

  return (
    <>
      <PageHeader
        title="Overview"
        description="What is on air right now."
        actions={
          <Button variant="primary" icon={<IconPlus />} onClick={() => setCreating(true)}>
            New station
          </Button>
        }
      />

      <div className="mb-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.4fr)]">
        <StatTile hero label="Listeners now" value={snapshot ? formatCount(totalListeners) : '-'} sub="All stations, Icecast and HLS" />
        <StatTile
          label="Stations on air from a studio"
          value={`${onStudio} of ${enabled.length}`}
          sub={
            inTrouble > 0
              ? `${plural(inTrouble, 'station')} need attention`
              : onEmergency > 0
                ? `${plural(onEmergency, 'station')} on the emergency file`
                : enabled.length === 0
                  ? 'No station is enabled'
                  : 'No problems reported'
          }
        />
        <Card className="px-4 py-2.5 sm:col-span-2 lg:col-span-1">
          <h2 className="mb-0.5 text-[13px] font-normal text-ink-3">System</h2>
          <ul className="divide-y divide-line">
            <HealthRow
              name="Audio engine"
              tone={engineOk === null ? 'neutral' : engineOk ? 'good' : 'critical'}
              label={engineOk === null ? 'Checking' : engineOk ? 'Running' : 'Unreachable'}
              detail={engineOk === false ? system?.engine.error : system?.engine.liquidsoapVersion ? `Liquidsoap ${system.engine.liquidsoapVersion}` : null}
            />
            <HealthRow
              name="Icecast"
              tone={icecastOk === null ? 'neutral' : icecastOk ? 'good' : 'critical'}
              label={icecastOk === null ? 'Checking' : icecastOk ? 'Running' : 'Not answering'}
              detail={icecastOk === false ? system?.icecast.error : system?.icecast.version}
            />
            <HealthRow
              name="PostHog analytics"
              tone={!posthog || posthog.length === 0 ? 'neutral' : posthogFailing.length > 0 ? 'warning' : 'good'}
              label={!posthog ? 'Checking' : posthog.length === 0 ? 'Off' : posthogFailing.length > 0 ? 'Failing' : 'Sending'}
              detail={
                !posthog || posthog.length === 0
                  ? null
                  : posthogFailing.length > 0
                    ? posthogFailing.length === 1
                      ? `${posthogFailing[0]!.station.name}: ${posthogFailing[0]!.lastError}`
                      : `${plural(posthogFailing.length, 'station')} cannot deliver`
                    : `${posthog.length} of ${plural(stations.length, 'station')}, ${posthogLastSent ? `last sent ${formatAgo(posthogLastSent)}` : 'nothing sent yet'}`
              }
            />
          </ul>
        </Card>
      </div>

      <h2 className="mb-3 text-[15px]">Stations</h2>
      {stationsError && stations.length === 0 ? (
        <Alert tone="critical" title="Could not load the stations">
          {stationsError}
        </Alert>
      ) : stationsLoading ? (
        <Spinner />
      ) : ordered.length === 0 ? (
        <Card>
          <EmptyState
            icon={<IconStation />}
            title="No stations yet"
            action={
              <Button variant="primary" icon={<IconPlus />} onClick={() => setCreating(true)}>
                New station
              </Button>
            }
          >
            A station has SRT inputs from your studio, an emergency file, and the streams your listeners tune in to.
          </EmptyState>
        </Card>
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {ordered.map((station) => (
            <StationCard key={station.id} station={station} />
          ))}
        </div>
      )}

      <NewStationDialog open={creating} onClose={() => setCreating(false)} />
    </>
  );
}
