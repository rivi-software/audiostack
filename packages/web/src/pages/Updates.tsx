import { SERVICES_ON_AIR, type ServiceChange, type UpdateJob, type UpdateStatus } from '@audiostack/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiFailure, errorMessage } from '../lib/api.ts';
import { formatAgo, formatDateTime, plural } from '../lib/format.ts';
import { StatusBadge } from '../ui/Badge.tsx';
import { Button } from '../ui/Button.tsx';
import { ConfirmDialog } from '../ui/Dialog.tsx';
import { Field, Select, type SelectOption } from '../ui/Field.tsx';
import { IconDownload, IconExternal, IconRefresh, IconServer } from '../ui/icons.ts';
import { Alert, Card, CardHeader, Spinner } from '../ui/misc.tsx';
import { useToast } from '../ui/Toast.tsx';

const REPO = 'https://github.com/rivi-software/audiostack';

/** What restarting a service means for the people involved. */
const EFFECT: Record<string, string> = {
  engine: 'every station restarts and is off the air for a few seconds',
  icecast: 'Icecast listeners are disconnected and have to reconnect',
  proxy: 'all listeners are disconnected for a moment',
  server: 'this dashboard is away for a few seconds',
  updater: 'no effect on air',
};

function Revision({ revision }: { revision: string | null }) {
  if (!revision) return <span className="text-ink-3">unknown</span>;
  const short = revision.slice(0, 12);
  if (!/^[0-9a-f]{40}$/.test(revision)) return <span className="font-mono">{short}</span>;
  return (
    <a className="font-mono text-accent-ink hover:underline" href={`${REPO}/commit/${revision}`} target="_blank" rel="noreferrer">
      {short}
    </a>
  );
}

function ChangeList({ changes }: { changes: ServiceChange[] }) {
  return (
    <ul className="mt-1 list-disc space-y-0.5 pl-5">
      {changes.map((change) => (
        <li key={change.service}>
          <span className="font-medium text-ink">{change.service}</span>: {EFFECT[change.service] ?? 'restarts'}
        </li>
      ))}
    </ul>
  );
}

function onAir(changes: ServiceChange[]): boolean {
  return changes.some((c) => SERVICES_ON_AIR.includes(c.service));
}

function JobPanel({ job }: { job: UpdateJob }) {
  const tone = job.state === 'running' ? 'info' : job.state === 'succeeded' ? 'good' : 'critical';
  const what = job.kind === 'apply' ? 'Update' : 'Check';
  const label = job.state === 'running' ? `${what} running` : job.state === 'succeeded' ? `${what} done` : `${what} failed`;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-ink-3">
        <StatusBadge tone={tone} size="sm">
          {label}
        </StatusBadge>
        <span>
          Version <span className="font-medium text-ink">{job.version}</span>, started {formatDateTime(job.startedAt)}
          {job.finishedAt ? `, finished ${formatAgo(job.finishedAt)}` : ''}
        </span>
      </div>
      {job.state === 'failed' ? (
        <Alert tone="critical" title={`The ${what.toLowerCase()} failed`}>
          {job.error}
        </Alert>
      ) : null}
      <details open={job.state === 'running'} className="rounded-md border border-line">
        <summary className="cursor-pointer px-3 py-1.5 text-[13px] text-ink-2">Output ({plural(job.log.length, 'line')})</summary>
        <pre className="max-h-80 overflow-auto border-t border-line bg-sunken px-3 py-2 font-mono text-[12px] leading-relaxed text-ink-2">{job.log.join('\n') || '(nothing yet)'}</pre>
      </details>
    </div>
  );
}

export function UpdatesSection() {
  const toast = useToast();
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The dashboard went away during an update: it is being restarted. */
  const [restarting, setRestarting] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [starting, setStarting] = useState<'check' | 'apply' | null>(null);
  /** The dashboard's own build when this page was opened, to notice that it was replaced. */
  const pageRevision = useRef<string | null | undefined>(undefined);
  const updating = useRef(false);

  const load = useCallback(async () => {
    try {
      const next = await api.get<UpdateStatus>('/updates');
      if (pageRevision.current === undefined) pageRevision.current = next.services.find((s) => s.service === 'server')?.revision ?? null;
      updating.current = next.job?.kind === 'apply' && next.job.state === 'running';
      setStatus(next);
      setError(null);
      setRestarting(false);
    } catch (cause) {
      if (updating.current && cause instanceof ApiFailure && (cause.status === 0 || cause.status >= 502)) setRestarting(true);
      else setError(errorMessage(cause));
    }
  }, []);

  const running = status?.job?.state === 'running';
  useEffect(() => {
    void load();
    // Quickly while something runs, now and then otherwise.
    const timer = window.setInterval(() => {
      // While something runs, also from a tab in the background: the outcome must not be missed.
      if (running || restarting || document.visibilityState === 'visible') void load();
    }, running || restarting ? 2000 : 30_000);
    return () => window.clearInterval(timer);
  }, [load, running, restarting]);

  if (!status) {
    return error ? <Alert tone="critical" title="Could not load the update status">{error}</Alert> : <Spinner />;
  }

  const images = status.mode === 'images';
  const current = status.version ?? '';
  // After a reload, carry on with the version that was checked last.
  const lastChecked = status.job?.kind === 'check' ? status.job.version : null;
  const fallback = lastChecked ?? (images ? current : 'main');
  const version = chosen ?? fallback;
  const release = status.releases.find((r) => r.tag === version);

  const seen = new Set<string>();
  const options: SelectOption<string>[] = [];
  const add = (value: string, label: string) => {
    if (seen.has(value)) return;
    seen.add(value);
    options.push({ value, label });
  };
  if (images) add(current, `${current} (in use now)`);
  add('main', 'main: the latest tested build');
  if (images) add('latest', 'latest: the newest release');
  for (const r of status.releases) add(r.tag, `${r.tag}${r.name && r.name !== r.tag ? `: ${r.name}` : ''}${r.prerelease ? ' (pre-release)' : ''}`);

  const job = status.job;
  // Only a check offers an install: after an update, what it found is installed (or rolled back).
  const check = job && job.kind === 'check' && job.version === version && job.state === 'succeeded' && job.result ? job.result : null;
  const canApply = status.available && !running && !restarting && check !== null && (check.changes.length > 0 || (images && version !== current));
  const serverRevision = status.services.find((s) => s.service === 'server')?.revision ?? null;
  const replaced = pageRevision.current !== undefined && pageRevision.current !== serverRevision;

  const start = async (kind: 'check' | 'apply') => {
    setStarting(kind);
    try {
      const next = await api.post<UpdateStatus>(kind === 'apply' ? '/updates/apply' : '/updates/check', { version });
      updating.current = kind === 'apply';
      setStatus(next);
      setConfirming(false);
    } catch (cause) {
      toast({ tone: 'critical', title: kind === 'apply' ? 'Could not start the update' : 'Could not check for updates', body: errorMessage(cause) });
    } finally {
      setStarting(null);
    }
  };

  return (
    <>
      <Card>
        <CardHeader
          icon={<IconServer />}
          title="Version in use"
          description={
            images ? (
              <>
                Prebuilt images from <span className="font-mono">{status.registry}</span>, version <span className="font-medium text-ink">{current}</span>.
              </>
            ) : status.mode === 'source' ? (
              'Images built on this server from its git checkout.'
            ) : undefined
          }
        />
        {status.services.length === 0 ? (
          <p className="p-4 text-sm text-ink-3">No information about the running services.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-[12px] uppercase tracking-wide text-ink-3">
                <tr>
                  <th className="px-4 py-2 font-medium">Service</th>
                  <th className="px-4 py-2 font-medium">Commit</th>
                  <th className="px-4 py-2 font-medium">Built</th>
                  <th className="px-4 py-2 font-medium">State</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {status.services.map((s) => (
                  <tr key={s.service}>
                    <td className="px-4 py-2 font-medium text-ink" title={s.image}>
                      {s.service}
                    </td>
                    <td className="px-4 py-2">
                      <Revision revision={s.revision} />
                    </td>
                    <td className="px-4 py-2 text-ink-2">{s.created ? formatDateTime(s.created) : '-'}</td>
                    <td className="px-4 py-2">
                      <StatusBadge tone={s.state === 'running' ? 'good' : 'warning'} size="sm">
                        {s.state}
                      </StatusBadge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card>
        <CardHeader
          icon={<IconDownload />}
          title="Update"
          description={
            images
              ? 'A check downloads the images of a version and compares them with the running ones. Nothing restarts until you install it.'
              : 'A check fetches the code and compares it with this checkout. Installing builds the images on this server, which takes several minutes.'
          }
        />
        <div className="space-y-4 p-4">
          {!status.available ? (
            <Alert tone="warning" title="Updates from the dashboard are not available">
              {status.reason}
            </Alert>
          ) : null}
          {restarting ? (
            <Alert tone="info" title="The dashboard is restarting">
              It is part of the update. This page reconnects by itself.
            </Alert>
          ) : null}
          {error && !restarting ? <Alert tone="critical">{error}</Alert> : null}
          {replaced && !running ? (
            <Alert
              tone="good"
              title="The dashboard was updated"
              actions={
                <Button size="sm" onClick={() => window.location.reload()}>
                  Reload
                </Button>
              }
            >
              Reload the page to use the new version.
            </Alert>
          ) : null}

          <div className="flex flex-wrap items-end gap-3">
            <Field
              label="Version"
              className="min-w-64 flex-1"
              hint={
                release ? (
                  <a className="inline-flex items-center gap-1 text-accent-ink hover:underline" href={release.url || `${REPO}/releases/tag/${release.tag}`} target="_blank" rel="noreferrer">
                    Release notes of {release.tag} <IconExternal aria-hidden className="size-3" />
                  </a>
                ) : version === 'main' ? (
                  'Every change that passed the tests, before it is released.'
                ) : undefined
              }
            >
              <Select value={version} onChange={setChosen} options={options} disabled={!status.available || running} />
            </Field>
            <Button icon={<IconRefresh />} onClick={() => void start('check')} loading={starting === 'check'} disabled={!status.available || running || restarting}>
              Check
            </Button>
            <Button variant="primary" icon={<IconDownload />} onClick={() => setConfirming(true)} disabled={!canApply}>
              Install
            </Button>
          </div>

          {check ? (
            check.changes.length === 0 ? (
              <Alert tone="good" title={images && version !== current ? `${version} has the same images` : 'Up to date'}>
                {images && version !== current
                  ? `Installing it only records ${version} as the version to follow. Nothing restarts.`
                  : `Version ${version} is what runs now.`}
              </Alert>
            ) : (
              <Alert tone={onAir(check.changes) ? 'warning' : 'info'} title={`Version ${version} is available`}>
                {check.commitsBehind ? `${plural(check.commitsBehind, 'new commit')}. ` : ''}
                Installing it restarts:
                <ChangeList changes={check.changes} />
              </Alert>
            )
          ) : status.available && !running ? (
            <p className="text-[13px] text-ink-3">Check a version to see what installing it would restart.</p>
          ) : null}

          {job ? <JobPanel job={job} /> : null}
        </div>
      </Card>

      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={() => start('apply')}
        title={`Install version ${version}?`}
        confirmLabel="Install"
        danger={check ? onAir(check.changes) : false}
      >
        {check && check.changes.length > 0 ? (
          <>
            <p>These services restart:</p>
            <ChangeList changes={check.changes} />
            {onAir(check.changes) ? <p className="font-medium text-ink">Listeners notice this. Choose a quiet moment.</p> : null}
          </>
        ) : (
          <p>Nothing restarts.</p>
        )}
        <p>If the new version does not start, the previous one is started again.</p>
      </ConfirmDialog>
    </>
  );
}
