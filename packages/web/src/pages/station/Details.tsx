import type { Station } from '@audiostack/shared';
import { useState } from 'react';
import { useLocation } from 'wouter';
import { api, errorMessage } from '../../lib/api.ts';
import { useData } from '../../lib/data.tsx';
import { Button } from '../../ui/Button.tsx';
import { ConfirmDialog } from '../../ui/Dialog.tsx';
import { Field, TextInput, Textarea, Toggle } from '../../ui/Field.tsx';
import { IconRefresh, IconSend, IconTrash } from '../../ui/icons.ts';
import { Alert, Card, CardHeader, CopyButton, CopyField } from '../../ui/misc.tsx';
import { useToast } from '../../ui/Toast.tsx';
import { useDraft } from './draft.ts';

function NowPlaying() {
  const { station } = useDraft();
  const { upsertStation } = useData();
  const toast = useToast();
  const [tokenAction, setTokenAction] = useState<'replace' | 'off' | null>(null);
  const tokenOn = station.metadataToken !== '';

  // A new token ends the old one at once; "off" closes the address entirely.
  const changeToken = async (enabled: boolean) => {
    try {
      upsertStation(await api.post<Station>(`/stations/${station.id}/metadata-token`, { enabled }));
      toast({ tone: 'good', title: enabled ? 'New token made' : 'Now-playing address turned off', body: enabled ? 'Give the new token to your playout system. The old one no longer works.' : undefined });
      setTokenAction(null);
    } catch (cause) {
      toast({ tone: 'critical', title: 'Could not change the token', body: errorMessage(cause) });
    }
  };
  const [title, setTitle] = useState('');
  const [artist, setArtist] = useState('');
  const [busy, setBusy] = useState(false);
  const endpoint = `${window.location.origin}/api/public/stations/${station.slug}/metadata`;
  const example = `curl -X POST '${endpoint}' \\\n  -H 'Authorization: Bearer ${station.metadataToken}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"title":"Song title","artist":"Artist"}'`;

  const send = async () => {
    if (!title.trim()) return;
    setBusy(true);
    try {
      await api.post(`/stations/${station.id}/metadata`, { title: title.trim(), artist: artist.trim() || undefined });
      toast({ tone: 'good', title: 'Now playing updated', body: 'Players show it within a few seconds.' });
      setTitle('');
      setArtist('');
    } catch (cause) {
      toast({ tone: 'critical', title: 'Could not update now playing', body: errorMessage(cause) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader title="Now playing" description="The studio sends audio only. Your playout system can post the current title here, and it is passed on to Icecast players and HLS." />
      <div className="space-y-4 p-4">
        {tokenOn ? (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <CopyField label="Address (POST)" value={endpoint} />
              <CopyField label="Token" value={station.metadataToken} secret />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" icon={<IconRefresh />} onClick={() => setTokenAction('replace')}>
                New token
              </Button>
              <Button variant="secondary" onClick={() => setTokenAction('off')}>
                Turn the address off
              </Button>
            </div>
          </>
        ) : (
          <Alert
            tone="warning"
            actions={
              <Button variant="secondary" onClick={() => void changeToken(true)}>
                Turn on with a new token
              </Button>
            }
          >
            The now-playing address is off. Playout systems cannot post titles for this station.
          </Alert>
        )}
        {tokenOn ? (
          <details className="rounded-md border border-line bg-sunken/60">
            <summary className="cursor-pointer select-none rounded-md px-3 py-2 text-sm font-medium text-ink-2 hover:text-ink">Example request</summary>
            <div className="border-t border-line p-3">
              <pre className="scroll-thin overflow-x-auto whitespace-pre font-mono text-xs text-ink-2">{example}</pre>
              <div className="mt-2">
                <CopyButton text={example} label="Copy example" />
              </div>
            </div>
          </details>
        ) : null}
        <form
          className="grid items-end gap-3 border-t border-line pt-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <Field label="Title">
            <TextInput value={title} onChange={setTitle} maxLength={200} placeholder="Set by hand, for a test" />
          </Field>
          <Field label="Artist">
            <TextInput value={artist} onChange={setArtist} maxLength={200} />
          </Field>
          <Button type="submit" icon={<IconSend />} loading={busy} disabled={!title.trim() || !station.enabled}>
            Send
          </Button>
        </form>
      </div>
      <ConfirmDialog
        open={tokenAction !== null}
        onClose={() => setTokenAction(null)}
        onConfirm={() => changeToken(tokenAction === 'replace')}
        title={tokenAction === 'replace' ? 'Make a new token?' : 'Turn the now-playing address off?'}
        confirmLabel={tokenAction === 'replace' ? 'Make new token' : 'Turn off'}
        danger
      >
        <p>
          {tokenAction === 'replace'
            ? 'The current token stops working at once. Playout systems that use it can no longer post titles until you give them the new one.'
            : 'Playout systems can no longer post titles for this station. You can turn it on again later, with a new token.'}
        </p>
      </ConfirmDialog>
    </Card>
  );
}

export function DetailsTab() {
  const { station, draft, update, errors } = useDraft();
  const { removeStation, reloadSystem } = useData();
  const toast = useToast();
  const [, navigate] = useLocation();
  const [deleting, setDeleting] = useState(false);

  const remove = async () => {
    try {
      await api.del(`/stations/${station.id}`);
      toast({ tone: 'good', title: `${station.name} deleted` });
      setDeleting(false);
      navigate('/');
      removeStation(station.id);
      void reloadSystem();
    } catch (cause) {
      toast({ tone: 'critical', title: 'Could not delete the station', body: errorMessage(cause) });
    }
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader title="Station" description="Name and details are sent to players and shown in Icecast directories." />
        <div className="space-y-4 p-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name" error={errors.name}>
              <TextInput value={draft.name} onChange={(name) => update((d) => ({ ...d, name }))} maxLength={80} />
            </Field>
            <Field label="Short name" hint={`Part of the HLS address: /hls/${draft.slug || 'station'}/master.m3u8`} error={errors.slug}>
              <TextInput value={draft.slug} onChange={(slug) => update((d) => ({ ...d, slug: slug.toLowerCase() }))} maxLength={40} mono spellCheck={false} autoCapitalize="none" />
            </Field>
          </div>
          {draft.slug !== station.slug ? (
            <Alert tone="warning">Changing the short name changes the HLS address and the now-playing address. Players that use the old ones stop working. Icecast mounts keep their names.</Alert>
          ) : null}
          <Field label="Description" error={errors.description}>
            <Textarea value={draft.description} onChange={(description) => update((d) => ({ ...d, description }))} maxLength={300} rows={2} />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Genre" error={errors.genre}>
              <TextInput value={draft.genre} onChange={(genre) => update((d) => ({ ...d, genre }))} maxLength={60} />
            </Field>
            <Field label="Website" hint="Starts with https://" error={errors.website}>
              <TextInput type="url" value={draft.website} onChange={(website) => update((d) => ({ ...d, website: website.trim() }))} maxLength={200} placeholder="https://" />
            </Field>
          </div>
          <div className="border-t border-line pt-4">
            <Toggle
              label="Station enabled"
              checked={draft.enabled}
              onChange={(enabled) => update((d) => ({ ...d, enabled }))}
              description={draft.enabled ? 'The station runs and its streams are on air.' : 'The station keeps its settings but runs nothing. Its streams are off air.'}
            />
          </div>
        </div>
      </Card>

      <NowPlaying />

      <Card className="border-critical/40">
        <CardHeader title="Delete station" description="Takes the station off air and removes its inputs, streams and emergency file. Listener history is kept." />
        <div className="p-4">
          <Button variant="danger" icon={<IconTrash />} onClick={() => setDeleting(true)}>
            Delete {station.name}
          </Button>
        </div>
      </Card>

      <ConfirmDialog open={deleting} onClose={() => setDeleting(false)} onConfirm={remove} title={`Delete ${station.name}?`} confirmLabel="Delete station" danger typeToConfirm={station.slug}>
        <p>This takes the station off air at once. Every listener is disconnected and the studio can no longer connect.</p>
        <p>This cannot be undone.</p>
      </ConfirmDialog>
    </div>
  );
}
