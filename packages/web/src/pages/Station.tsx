import type { SaveStationResponse, Station, StationInput } from '@audiostack/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'wouter';
import { api, ApiFailure, errorMessage } from '../lib/api.ts';
import { useData } from '../lib/data.tsx';
import { formatCount } from '../lib/format.ts';
import { useDocumentTitle } from '../lib/hooks.ts';
import { useLive, useStationListeners } from '../lib/live.tsx';
import { stationState } from '../lib/state.ts';
import { StatusBadge } from '../ui/Badge.tsx';
import { IconActivity, IconArchive, IconCable, IconChart, IconChevronRight, IconEmergency, IconListeners, IconLogs, IconRadio, IconSettings } from '../ui/icons.ts';
import { EmptyState, SaveBar, Spinner } from '../ui/misc.tsx';
import { TabPanel, Tabs, type TabItem } from '../ui/Tabs.tsx';
import { useToast } from '../ui/Toast.tsx';
import { AnalyticsTab } from './station/Analytics.tsx';
import { DetailsTab } from './station/Details.tsx';
import { DraftContext, errorCount, firstTabWithErrors, saveEffect, toInput, validateDraft, type StationTab } from './station/draft.ts';
import { EmergencyTab } from './station/Emergency.tsx';
import { InputsTab } from './station/Inputs.tsx';
import { LiveTab } from './station/Live.tsx';
import { LoggerTab } from './station/Logger.tsx';
import { LogsTab } from './station/Logs.tsx';
import { StreamsTab } from './station/Streams.tsx';

const TAB_IDS: StationTab[] = ['live', 'inputs', 'streams', 'emergency', 'analytics', 'logger', 'settings', 'logs'];

export function StationPage({ id, tab }: { id: string; tab?: string }) {
  const { stations, stationsLoading, stationsError } = useData();
  const station = stations.find((s) => s.id === id);
  if (!station) {
    if (stationsLoading) return <Spinner />;
    return (
      <EmptyState title={stationsError ? 'Could not load this station' : 'Station not found'} action={<Link href="/" className="text-accent-ink underline">Back to the overview</Link>}>
        {stationsError ?? 'It may have been deleted.'}
      </EmptyState>
    );
  }
  const active = TAB_IDS.includes(tab as StationTab) ? (tab as StationTab) : 'live';
  return <StationEditor station={station} tab={active} />;
}

function StationEditor({ station, tab }: { station: Station; tab: StationTab }) {
  useDocumentTitle(station.name);
  const { upsertStation, reloadSystem } = useData();
  const { snapshot } = useLive();
  const listeners = useStationListeners(station.id);
  const toast = useToast();
  const [, navigate] = useLocation();

  const base = useMemo(() => toInput(station), [station]);
  const baseJson = useMemo(() => JSON.stringify(base), [base]);
  const [draft, setDraft] = useState<StationInput>(base);
  const [saving, setSaving] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});

  // Follow changes that arrive from the server, but never throw away local edits.
  const lastBase = useRef(baseJson);
  useEffect(() => {
    if (lastBase.current === baseJson) return;
    const previous = lastBase.current;
    lastBase.current = baseJson;
    setDraft((current) => (JSON.stringify(current) === previous ? base : current));
  }, [base, baseJson]);

  const dirty = JSON.stringify(draft) !== baseJson;
  const clientErrors = useMemo(() => (showErrors ? validateDraft(draft) : {}), [draft, showErrors]);
  const errors = useMemo(() => ({ ...serverErrors, ...clientErrors }), [serverErrors, clientErrors]);

  const update = useCallback((change: (draft: StationInput) => StationInput) => {
    setDraft(change);
    setServerErrors({});
  }, []);

  const goTab = useCallback((next: StationTab) => navigate(`/stations/${station.id}/${next}`, { replace: true }), [navigate, station.id]);

  // Warn before losing edits: on reload/close, and on links that leave this station.
  useEffect(() => {
    if (!dirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    const onClick = (event: MouseEvent) => {
      const link = (event.target as Element | null)?.closest?.('a[href]');
      if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
      const href = link.getAttribute('href') ?? '';
      if (!href.startsWith('/') || href.startsWith(`/stations/${station.id}`)) return;
      if (!window.confirm('Leave this station? Your unsaved changes will be lost.')) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener('beforeunload', beforeUnload);
    document.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      document.removeEventListener('click', onClick, true);
    };
  }, [dirty, station.id]);

  const save = async () => {
    const problems = validateDraft(draft);
    if (Object.keys(problems).length > 0) {
      setShowErrors(true);
      const target = firstTabWithErrors(problems);
      if (target && errorCount(problems, tab) === 0) goTab(target);
      toast({ tone: 'warning', title: 'Not saved', body: 'Some fields need attention. They are marked on the page.' });
      return;
    }
    setSaving(true);
    try {
      const result = await api.put<SaveStationResponse>(`/stations/${station.id}`, draft);
      const saved = toInput(result.station);
      lastBase.current = JSON.stringify(saved);
      setDraft(saved);
      setShowErrors(false);
      setServerErrors({});
      upsertStation(result.station);
      void reloadSystem();
      announce(result);
    } catch (cause) {
      if (cause instanceof ApiFailure && Object.keys(cause.fields).length > 0) {
        setServerErrors(cause.fields);
        const target = firstTabWithErrors(cause.fields);
        if (target && errorCount(cause.fields, tab) === 0) goTab(target);
        toast({ tone: 'warning', title: 'Not saved', body: 'Some fields need attention. They are marked on the page.' });
      } else {
        toast({ tone: 'critical', title: 'Could not save', body: errorMessage(cause) });
      }
    } finally {
      setSaving(false);
    }
  };

  const announce = (result: SaveStationResponse) => {
    const apply = result.apply;
    if (!apply) {
      toast({ tone: 'warning', title: 'Saved, but not applied', body: 'The engine could not be reached. What is on air has not changed. The change is applied when the engine is back.' });
      return;
    }
    switch (apply.action) {
      case 'unchanged':
        toast({ tone: 'good', title: 'Saved', body: 'Applied live. Nothing was interrupted.' });
        break;
      case 'restarted':
        toast({
          tone: 'good',
          title: 'Saved. The station restarted',
          body: result.station.icecastFallback && result.station.fallback
            ? 'This takes a few seconds. Icecast listeners stay connected and hear the emergency file meanwhile.'
            : 'This takes a few seconds. Listeners may have been disconnected.',
        });
        break;
      case 'started':
        toast({ tone: 'good', title: 'Saved. The station is starting', body: 'It is on air in a few seconds.' });
        break;
      case 'stopped':
        toast({ tone: 'info', title: 'Saved. The station is stopped', body: 'Nothing is on air for this station.' });
        break;
      case 'rejected':
        toast({
          tone: 'critical',
          title: 'Saved, but the engine rejected it',
          body: `The previous configuration is still on air. ${apply.error ?? ''}`.trim(),
          durationMs: 30_000,
        });
        break;
    }
  };

  const runtime = snapshot?.stations[station.id] ?? null;
  const state = stationState(station, runtime, snapshot?.engineOk ?? true, snapshot !== null);

  const tabs: TabItem<StationTab>[] = [
    { id: 'live', label: 'Live', icon: <IconActivity /> },
    { id: 'inputs', label: 'Inputs', icon: <IconCable />, errors: errorCount(errors, 'inputs') },
    { id: 'streams', label: 'Streams', icon: <IconRadio />, errors: errorCount(errors, 'streams') },
    { id: 'emergency', label: 'Emergency', icon: <IconEmergency />, errors: errorCount(errors, 'emergency') },
    { id: 'analytics', label: 'Analytics', icon: <IconChart />, errors: errorCount(errors, 'analytics') },
    { id: 'logger', label: 'Logger', icon: <IconArchive />, errors: errorCount(errors, 'logger') },
    { id: 'settings', label: 'Settings', icon: <IconSettings />, errors: errorCount(errors, 'settings') },
    { id: 'logs', label: 'Logs', icon: <IconLogs /> },
  ];

  const draftValue = useMemo(() => ({ station, draft, update, errors, dirty }), [station, draft, update, errors, dirty]);
  const effect = dirty ? saveEffect(station, draft) : 'live';
  const saveNote = {
    live: 'These changes apply live, without an interruption.',
    restart: 'Saving restarts this station for a few seconds.',
    start: 'Saving starts this station.',
    stop: 'Saving takes this station off air.',
  }[effect];

  return (
    <DraftContext.Provider value={draftValue}>
      <nav aria-label="Breadcrumb" className="mb-2 flex items-center gap-1 text-[13px] text-ink-3">
        <Link href="/" className="rounded hover:text-ink hover:underline">
          Overview
        </Link>
        <IconChevronRight aria-hidden className="size-3.5" />
        <span className="truncate text-ink-2">{station.name}</span>
      </nav>
      <header className="mb-4 border-b border-line">
        <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2">
          <h1 className="min-w-0 truncate text-xl">{station.name}</h1>
          <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
          <span className="ml-auto inline-flex items-center gap-1.5 text-sm text-ink-2">
            <IconListeners aria-hidden className="size-4 text-ink-3" />
            <span className="nums font-semibold text-ink">{formatCount(listeners.total)}</span>
            {station.maxListeners > 0 ? (
              <>
                {' '}
                of <span className="nums">{formatCount(station.maxListeners)}</span>
              </>
            ) : null}{' '}
            listening now
            {station.enabled && station.maxListeners > 0 && listeners.total >= station.maxListeners ? (
              <StatusBadge tone="warning" size="sm">
                Full
              </StatusBadge>
            ) : null}
          </span>
        </div>
        <Tabs tabs={tabs} value={tab} onChange={goTab} label="Station sections" />
      </header>

      <TabPanel id={tab}>
        {tab === 'live' ? <LiveTab /> : null}
        {tab === 'inputs' ? <InputsTab /> : null}
        {tab === 'streams' ? <StreamsTab /> : null}
        {tab === 'emergency' ? <EmergencyTab /> : null}
        {tab === 'analytics' ? <AnalyticsTab /> : null}
        {tab === 'logger' ? <LoggerTab /> : null}
        {tab === 'settings' ? <DetailsTab /> : null}
        {tab === 'logs' ? <LogsTab /> : null}
      </TabPanel>

      <SaveBar
        dirty={dirty}
        saving={saving}
        onSave={() => void save()}
        onDiscard={() => {
          setDraft(base);
          setShowErrors(false);
          setServerErrors({});
        }}
        problems={Object.keys(errors).length}
        note={saveNote}
      />
    </DraftContext.Provider>
  );
}
