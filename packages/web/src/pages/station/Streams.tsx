import { CODECS, CODEC_INFO, hlsUrl, listenUrl, newStream, type Codec, type OutputKind, type Stream } from '@audiostack/shared';
import { Link } from 'wouter';
import { StreamPlayer } from '../../components/Player.tsx';
import { streamBase, useData } from '../../lib/data.tsx';
import { formatCount } from '../../lib/format.ts';
import { useStationListeners } from '../../lib/live.tsx';
import { StatusBadge } from '../../ui/Badge.tsx';
import { Button, IconButton } from '../../ui/Button.tsx';
import { Field, NumberInput, Select, TextInput, Toggle } from '../../ui/Field.tsx';
import { IconListeners, IconPlus, IconRadio, IconTrash } from '../../ui/icons.ts';
import { Alert, Card, CardHeader, CopyField, EmptyState } from '../../ui/misc.tsx';
import { useDraft } from './draft.ts';

const MAX_STREAMS = 16;

/** The name a stream gets when it is created. A stream that still has it follows codec and bitrate changes. */
function defaultName(output: OutputKind, codec: Codec, bitrate: number): string {
  const info = CODEC_INFO[codec];
  const base = info.lossless ? info.label : `${info.label} ${bitrate}`;
  return output === 'hls' ? `HLS ${base}` : base;
}

function withFormat(stream: Stream, change: Partial<Pick<Stream, 'codec' | 'bitrate'>>): Stream {
  const codec = change.codec ?? stream.codec;
  const info = CODEC_INFO[codec];
  const previous = CODEC_INFO[stream.codec];
  const wanted = change.bitrate ?? stream.bitrate;
  const bitrate = info.lossless ? 0 : info.bitrates.includes(wanted) ? wanted : info.defaultBitrate;
  const sampleRate = info.sampleRates.includes(stream.sampleRate) ? stream.sampleRate : (info.sampleRates.at(-1) ?? 48000);
  const channels = info.channels.includes(stream.channels) ? stream.channels : (info.channels.at(-1) ?? 2);
  // Keep "/station.mp3" in step with the codec while the operator has not picked another ending.
  const mount = stream.output === 'icecast' && stream.mount.endsWith(`.${previous.ext}`) ? `${stream.mount.slice(0, -previous.ext.length)}${info.ext}` : stream.mount;
  const name = stream.name === defaultName(stream.output, stream.codec, stream.bitrate) ? defaultName(stream.output, codec, bitrate) : stream.name;
  return { ...stream, codec, bitrate, sampleRate, channels, mount, name };
}

function StreamEditor({ stream, index }: { stream: Stream; index: number }) {
  const { station, draft, update, errors } = useDraft();
  const { system } = useData();
  const listeners = useStationListeners(station.id);
  const info = CODEC_INFO[stream.codec];
  const path = `streams.${index}`;

  const set = (change: Partial<Stream>) => update((d) => ({ ...d, streams: d.streams.map((s, i) => (i === index ? { ...s, ...change } : s)) }));
  const setFormat = (change: Partial<Pick<Stream, 'codec' | 'bitrate'>>) => update((d) => ({ ...d, streams: d.streams.map((s, i) => (i === index ? withFormat(s, change) : s)) }));

  const saved = station.streams.find((s) => s.id === stream.id);
  const playable = station.enabled && saved !== undefined && saved.enabled && saved.mount === stream.mount && saved.output === stream.output;
  const url = listenUrl(streamBase(system), draft, stream);
  const codecOptions = CODECS.filter((codec) => CODEC_INFO[codec].outputs.includes(stream.output)).map((codec) => ({ value: codec, label: CODEC_INFO[codec].label }));

  return (
    <Card as="li">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
        <h3 className="min-w-0 flex-1 truncate text-[15px]">{stream.name || 'Unnamed stream'}</h3>
        {saved ? (
          <span className="inline-flex items-center gap-1 text-[13px] text-ink-2" title="Listeners on this stream right now">
            <IconListeners aria-hidden className="size-3.5 text-ink-3" />
            <span className="nums">{formatCount(listeners.byStream.get(stream.id) ?? 0)}</span>
            <span className="sr-only">listeners</span>
          </span>
        ) : (
          <span className="text-[13px] text-ink-3">Not saved yet</span>
        )}
        <Toggle compact label={`${stream.name || 'Stream'} enabled`} checked={stream.enabled} onChange={(enabled) => set({ enabled })} />
        <IconButton label={`Remove ${stream.name || 'stream'}`} size="sm" onClick={() => update((d) => ({ ...d, streams: d.streams.filter((_, i) => i !== index) }))}>
          <IconTrash />
        </IconButton>
      </div>
      <div className="space-y-4 p-4">
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1.2fr)_minmax(0,0.9fr)_minmax(0,0.9fr)_minmax(0,0.8fr)]">
          <Field label="Name" error={errors[`${path}.name`]} className="col-span-2 lg:col-span-1">
            <TextInput value={stream.name} onChange={(name) => set({ name })} maxLength={60} />
          </Field>
          <Field label="Codec" error={errors[`${path}.codec`]}>
            <Select value={stream.codec} onChange={(codec) => setFormat({ codec })} options={codecOptions} />
          </Field>
          <Field label="Bitrate" error={errors[`${path}.bitrate`]}>
            {info.lossless ? (
              <Select value={0} onChange={() => undefined} options={[{ value: 0, label: 'Lossless' }]} disabled />
            ) : (
              <Select value={stream.bitrate} onChange={(bitrate) => setFormat({ bitrate })} options={info.bitrates.map((b) => ({ value: b, label: `${b} kbps` }))} />
            )}
          </Field>
          <Field label="Sample rate" error={errors[`${path}.sampleRate`]}>
            <Select
              value={stream.sampleRate}
              onChange={(sampleRate) => set({ sampleRate })}
              options={info.sampleRates.map((r) => ({ value: r, label: `${r / 1000} kHz` }))}
              disabled={info.sampleRates.length === 1}
            />
          </Field>
          <Field label="Channels" error={errors[`${path}.channels`]}>
            <Select
              value={stream.channels}
              onChange={(channels) => set({ channels })}
              options={info.channels.map((c) => ({ value: c, label: c === 1 ? 'Mono' : 'Stereo' }))}
              disabled={info.channels.length === 1}
            />
          </Field>
        </div>
        <p className="-mt-2 text-[13px] text-ink-3">{info.hint}</p>

        {stream.output === 'icecast' ? (
          <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_11rem]">
            <Field label="Mount" hint="The path listeners connect to, for example /station.mp3." error={errors[`${path}.mount`]}>
              <TextInput value={stream.mount} onChange={(mount) => set({ mount })} mono spellCheck={false} autoCapitalize="none" maxLength={64} />
            </Field>
            <Field label="Listener limit" hint="For this stream alone. 0 means no limit." error={errors[`${path}.maxListeners`]}>
              <NumberInput value={stream.maxListeners} onChange={(maxListeners) => set({ maxListeners: Math.max(0, Math.round(maxListeners)) })} min={0} step={1} />
            </Field>
          </div>
        ) : null}

        {stream.output === 'icecast' ? (
          <div className="grid items-end gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
            <CopyField label="Listen address" value={url} />
            <div className="pb-0.5">
              {playable ? <StreamPlayer url={url} kind="icecast" label={stream.name} /> : <p className="py-1 text-[13px] text-ink-3">{station.enabled ? 'Save to listen in.' : 'Station is disabled.'}</p>}
            </div>
          </div>
        ) : null}
      </div>
    </Card>
  );
}

/** The limit on everyone who listens to the station, whichever stream they picked. */
function StationLimit() {
  const { station, draft, update, errors } = useDraft();
  const listeners = useStationListeners(station.id).total;
  const limit = draft.maxListeners;
  const saved = station.maxListeners === limit;

  return (
    <Card>
      <CardHeader
        icon={<IconListeners />}
        title="Listener limit"
        description="The most listeners this station takes at the same time, counted over all its Icecast streams and HLS together."
      />
      <div className="grid items-start gap-x-6 gap-y-3 p-4 sm:grid-cols-[11rem_minmax(0,1fr)]">
        <Field label="Most listeners" hint="0 means no limit." error={errors.maxListeners}>
          <NumberInput value={limit} onChange={(maxListeners) => update((d) => ({ ...d, maxListeners: Math.max(0, Math.round(maxListeners)) }))} min={0} max={1_000_000} step={1} />
        </Field>
        <div className="space-y-1.5 text-[13px] text-ink-2 sm:pt-6">
          {limit > 0 ? (
            <>
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span>
                  <span className="nums font-semibold text-ink">{formatCount(listeners)}</span> of <span className="nums">{formatCount(limit)}</span> listening now
                </span>
                {saved && station.enabled && listeners >= limit ? (
                  <StatusBadge tone="warning" size="sm">
                    Full
                  </StatusBadge>
                ) : null}
              </p>
              <p>
                {listeners > limit
                  ? 'More people than that are listening now. They stay connected. Nobody new gets in until fewer than the limit are left.'
                  : 'When the station is full, a new listener is turned away and can try again later. Nobody who is listening is disconnected.'}
              </p>
            </>
          ) : (
            <p>No limit: everyone who connects can listen.</p>
          )}
        </div>
      </div>
    </Card>
  );
}

export function StreamsTab() {
  const { station, draft, update, errors } = useDraft();
  const { system } = useData();
  const icecast = draft.streams.map((stream, index) => ({ stream, index })).filter((item) => item.stream.output === 'icecast');
  const hls = draft.streams.map((stream, index) => ({ stream, index })).filter((item) => item.stream.output === 'hls');
  const full = draft.streams.length >= MAX_STREAMS;
  const base = streamBase(system);
  const playlist = hlsUrl(base, draft);
  const savedHls = station.enabled && station.slug === draft.slug && station.streams.some((s) => s.output === 'hls' && s.enabled);

  const uniqueMount = (ext: string): string => {
    const taken = new Set(draft.streams.map((s) => s.mount.toLowerCase()));
    let candidate = `/${draft.slug}.${ext}`;
    for (let n = 2; taken.has(candidate.toLowerCase()); n += 1) candidate = `/${draft.slug}-${n}.${ext}`;
    return candidate;
  };

  const addIcecast = () => {
    // Offer a codec this station does not stream yet, MP3 first.
    const used = new Set(icecast.map((item) => item.stream.codec));
    const codec = (['mp3', 'aac', 'opus', 'he-aac', 'flac', 'vorbis', 'he-aac-v2'] as Codec[]).find((c) => !used.has(c)) ?? 'mp3';
    const stream = newStream({ output: 'icecast', codec }, draft.slug);
    update((d) => ({ ...d, streams: [...d.streams, { ...stream, mount: uniqueMount(CODEC_INFO[codec].ext) }] }));
  };
  const addHls = () => {
    const used = new Set(hls.filter((item) => item.stream.codec === 'aac').map((item) => item.stream.bitrate));
    const bitrate = [96, 192, 128, 64, 256, 320, 160].find((b) => !used.has(b)) ?? 96;
    update((d) => ({ ...d, streams: [...d.streams, newStream({ output: 'hls', codec: 'aac', bitrate }, d.slug)] }));
  };

  const setHls = (change: Partial<typeof draft.hls>) => update((d) => ({ ...d, hls: { ...d.hls, ...change } }));
  const delay = Math.round(draft.hls.segmentDuration * 3);

  return (
    <div className="space-y-6">
      {!system?.publicStreamUrl ? (
        <Alert tone="info">
          The public stream address is not set, so listen addresses below use this page's address.{' '}
          <Link href="/settings" className="font-medium underline">
            Set it in Settings
          </Link>
          .
        </Alert>
      ) : null}
      {errors.streams ? <Alert tone="critical">{errors.streams}</Alert> : null}

      <StationLimit />

      <section aria-labelledby="icecast-heading">
        <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
          <div className="max-w-2xl">
            <h2 id="icecast-heading" className="text-[15px]">
              Icecast streams
            </h2>
            <p className="mt-0.5 text-sm text-ink-2">One continuous stream per mount. Works in every radio player, app and smart speaker.</p>
          </div>
          <Button icon={<IconPlus />} onClick={addIcecast} disabled={full}>
            Add Icecast stream
          </Button>
        </div>
        {icecast.length === 0 ? (
          <Card>
            <EmptyState icon={<IconRadio />} title="No Icecast streams">
              Add one to give listeners a normal stream address.
            </EmptyState>
          </Card>
        ) : (
          <ul className="space-y-3">
            {icecast.map(({ stream, index }) => (
              <StreamEditor key={stream.id} stream={stream} index={index} />
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="hls-heading">
        <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
          <div className="max-w-2xl">
            <h2 id="hls-heading" className="text-[15px]">
              HLS
            </h2>
            <p className="mt-0.5 text-sm text-ink-2">
              All HLS qualities share one playlist address. The player picks the best quality for the listener's connection and switches while playing.
            </p>
          </div>
          <Button icon={<IconPlus />} onClick={addHls} disabled={full}>
            Add HLS quality
          </Button>
        </div>

        {hls.length === 0 ? (
          <Card>
            <EmptyState icon={<IconRadio />} title="HLS is off">
              Add a quality to publish an HLS playlist for this station.
            </EmptyState>
          </Card>
        ) : (
          <div className="space-y-3">
            <Card>
              <CardHeader title="Playlist" description="Give this one address to players and apps." />
              <div className="space-y-4 p-4">
                <div className="grid items-end gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
                  <CopyField label="HLS address" value={playlist} />
                  <div className="pb-0.5">
                    {savedHls ? <StreamPlayer url={playlist} kind="hls" label="HLS playlist" /> : <p className="py-1 text-[13px] text-ink-3">{station.enabled ? 'Save to listen in.' : 'Station is disabled.'}</p>}
                  </div>
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="Segment length" hint={`Listeners hear the program about ${delay} seconds late.`} error={errors['hls.segmentDuration']}>
                    <NumberInput value={draft.hls.segmentDuration} onChange={(segmentDuration) => setHls({ segmentDuration })} min={2} max={10} step={1} suffix="s" />
                  </Field>
                  <Field label="Segments in the playlist" hint={`The playlist covers ${Math.round(draft.hls.segmentDuration * draft.hls.segments)} seconds.`} error={errors['hls.segments']}>
                    <NumberInput value={draft.hls.segments} onChange={(segments) => setHls({ segments: Math.round(segments) })} min={3} max={30} step={1} />
                  </Field>
                </div>
              </div>
            </Card>
            <ul className="space-y-3">
              {hls.map(({ stream, index }) => (
                <StreamEditor key={stream.id} stream={stream} index={index} />
              ))}
            </ul>
          </div>
        )}
      </section>

      {full ? <p className="text-[13px] text-ink-3">A station can have at most {MAX_STREAMS} streams.</p> : null}
    </div>
  );
}
