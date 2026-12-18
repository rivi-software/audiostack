import type { Station } from '@audiostack/shared';
import { useRef, useState, type DragEvent } from 'react';
import { api, errorMessage } from '../../lib/api.ts';
import { cx } from '../../lib/cx.ts';
import { useData } from '../../lib/data.tsx';
import { formatBytes, formatClock, formatFull } from '../../lib/format.ts';
import { Button } from '../../ui/Button.tsx';
import { ConfirmDialog } from '../../ui/Dialog.tsx';
import { Field, NumberInput, Toggle } from '../../ui/Field.tsx';
import { IconFile, IconTrash, IconUpload } from '../../ui/icons.ts';
import { Alert, Card, CardHeader, Stat } from '../../ui/misc.tsx';
import { useToast } from '../../ui/Toast.tsx';
import { useDraft } from './draft.ts';

function FileCard() {
  const { station } = useDraft();
  const { upsertStation } = useData();
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [removing, setRemoving] = useState(false);
  const file = station.fallback;
  const uploading = progress !== null;

  const upload = async (picked: File | undefined) => {
    if (!picked || uploading) return;
    if (!picked.type.startsWith('audio/') && !/\.(mp3|wav|flac|ogg|oga|opus|m4a|aac|aiff?|wma)$/i.test(picked.name)) {
      setError('This does not look like an audio file. Use MP3, WAV, FLAC, Ogg, Opus or M4A.');
      return;
    }
    setError(null);
    setProgress(0);
    try {
      const updated = await api.upload<Station>(`/stations/${station.id}/fallback`, picked, setProgress);
      upsertStation(updated);
      toast({ tone: 'good', title: file ? 'Emergency file replaced' : 'Emergency file uploaded', body: 'It is in use from now on. Nothing was interrupted.' });
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setProgress(null);
      if (input.current) input.current.value = '';
    }
  };

  const remove = async () => {
    try {
      const updated = await api.del<Station>(`/stations/${station.id}/fallback`);
      upsertStation(updated);
      toast({ tone: 'warning', title: 'Emergency file removed', body: 'This station now broadcasts silence when every input fails.' });
      setRemoving(false);
    } catch (cause) {
      toast({ tone: 'critical', title: 'Could not remove the file', body: errorMessage(cause) });
    }
  };

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    void upload(event.dataTransfer.files[0]);
  };

  return (
    <Card>
      <CardHeader
        icon={<IconFile />}
        title="Emergency file"
        description="Plays in a loop when no studio input is delivering audio. Pick something that works on repeat: music with station IDs, a few minutes or longer."
      />
      <div className="space-y-4 p-4">
        {file ? (
          <div className="space-y-3">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4">
              <div className="col-span-2 min-w-0">
                <dt className="text-xs text-ink-3">File</dt>
                <dd className="truncate text-sm font-medium text-ink" title={file.name}>
                  {file.name}
                </dd>
              </div>
              <Stat label="Length">{formatClock(file.durationSec)}</Stat>
              <Stat label="Size on server">{formatBytes(file.size)}</Stat>
              <div className="col-span-2 sm:col-span-4">
                <dt className="text-xs text-ink-3">Uploaded</dt>
                <dd className="text-sm text-ink">{formatFull(file.uploadedAt)}</dd>
              </div>
            </dl>
            {/* biome-ignore lint/a11y/useMediaCaption: a music bed has no captions */}
            <audio controls preload="none" src={`/api/stations/${station.id}/fallback/audio?v=${encodeURIComponent(file.version)}`} className="h-10 w-full max-w-xl" aria-label="Preview of the emergency file" />
          </div>
        ) : (
          <Alert tone="critical" title="No emergency file">
            If every input fails, this station broadcasts silence. Upload a file so listeners hear something instead.
          </Alert>
        )}

        <div
          onDragOver={(event) => {
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          className={cx('rounded-lg border border-dashed px-4 py-5 text-center transition-colors', dragging ? 'tint-accent border-accent' : 'border-line-strong')}
        >
          {uploading ? (
            <div className="mx-auto max-w-sm" role="status">
              <p className="mb-2 text-sm text-ink-2">{progress >= 1 ? 'Checking and converting the file' : `Uploading ${Math.round(progress * 100)} %`}</p>
              <div className="h-1.5 overflow-hidden rounded-full bg-accent-track">
                <div className="h-full rounded-full bg-accent transition-[width] duration-200" style={{ width: `${Math.max(3, progress * 100)}%` }} />
              </div>
            </div>
          ) : (
            <>
              <p className="text-sm text-ink-2">Drop an audio file here, or</p>
              <div className="mt-2 flex flex-wrap justify-center gap-2">
                <Button icon={<IconUpload />} onClick={() => input.current?.click()}>
                  {file ? 'Replace file' : 'Choose file'}
                </Button>
                {file ? (
                  <Button icon={<IconTrash />} onClick={() => setRemoving(true)}>
                    Remove
                  </Button>
                ) : null}
              </div>
              <p className="mt-2 text-[13px] text-ink-3">MP3, WAV, FLAC, Ogg, Opus or M4A. The server converts it once; replacing it never interrupts the broadcast.</p>
            </>
          )}
          <input ref={input} type="file" accept="audio/*,.mp3,.wav,.flac,.ogg,.oga,.opus,.m4a,.aac,.aif,.aiff" className="sr-only" tabIndex={-1} aria-label="Emergency audio file" onChange={(event) => void upload(event.target.files?.[0])} />
        </div>
        {error ? <Alert tone="critical">{error}</Alert> : null}
      </div>

      <ConfirmDialog open={removing} onClose={() => setRemoving(false)} onConfirm={remove} title="Remove the emergency file?" confirmLabel="Remove file" danger>
        <p>Without it, {station.name} broadcasts silence whenever every input fails.</p>
      </ConfirmDialog>
    </Card>
  );
}

export function EmergencyTab() {
  const { station, draft, update, errors } = useDraft();
  const silence = draft.silence;
  const setSilence = (change: Partial<typeof silence>) => update((d) => ({ ...d, silence: { ...d.silence, ...change } }));

  return (
    <div className="space-y-4">
      <FileCard />

      <Card>
        <CardHeader title="Silence detection" description="Takes an input off air when it is connected but sends no audio. Changes here apply live, without an interruption." />
        <div className="space-y-4 p-4">
          <Toggle
            label="Detect silence"
            checked={silence.enabled}
            onChange={(enabled) => setSilence({ enabled })}
            description={silence.enabled ? 'A silent input is skipped, like a disconnected one.' : 'Only a lost connection takes an input off air. A connected but silent studio stays on air.'}
          />
          <div className={cx('grid gap-4 sm:grid-cols-3', !silence.enabled && 'opacity-60')}>
            <Field label="Silence threshold" hint="Audio below this level counts as silence. Typical: -45 dB." error={errors['silence.thresholdDb']}>
              <NumberInput value={silence.thresholdDb} onChange={(thresholdDb) => setSilence({ thresholdDb })} min={-90} max={-10} step={1} suffix="dB" disabled={!silence.enabled} />
            </Field>
            <Field label="Switch away after" hint="Seconds of silence before the input is taken off air." error={errors['silence.maxSilenceSec']}>
              <NumberInput value={silence.maxSilenceSec} onChange={(maxSilenceSec) => setSilence({ maxSilenceSec })} min={2} max={600} step={1} suffix="s" disabled={!silence.enabled} />
            </Field>
            <Field label="Return after" hint="Seconds of continuous audio before the input may come back." error={errors['silence.minAudioSec']}>
              <NumberInput value={silence.minAudioSec} onChange={(minAudioSec) => setSilence({ minAudioSec })} min={0.5} max={600} step={0.5} suffix="s" disabled={!silence.enabled} />
            </Field>
          </div>
          {silence.enabled ? (
            <p className="text-[13px] text-ink-3">
              With these values: after {silence.maxSilenceSec} s below {silence.thresholdDb} dB the next source takes over. The input returns once it has sent audio for {silence.minAudioSec} s. Use a longer
              time for stations with quiet passages, such as classical music or speech with pauses.
            </p>
          ) : null}
        </div>
      </Card>

      <Card>
        <CardHeader title="Keep Icecast listeners connected" description="A second safety net, inside Icecast itself." />
        <div className="space-y-3 p-4">
          <Toggle
            label="Icecast plays the emergency file while the station process is away"
            checked={draft.icecastFallback}
            onChange={(icecastFallback) => update((d) => ({ ...d, icecastFallback }))}
            description="During a restart, a crash or an engine update, listeners on Icecast streams stay connected and hear a copy of the emergency file. They move back automatically when the station returns. HLS is not covered."
          />
          {errors.icecastFallback ? <Alert tone="critical">{errors.icecastFallback}</Alert> : null}
          {draft.icecastFallback && !station.fallback ? <Alert tone="warning">This needs an emergency file. Until one is uploaded, listeners are disconnected when the station process stops.</Alert> : null}
        </div>
      </Card>
    </div>
  );
}
