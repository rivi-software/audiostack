import {
  CODEC_INFO,
  LOGGER_CODEC,
  LOGGER_FILE_INFO,
  LOGGER_FORMATS,
  loggerConfigured,
  loggerObjectKey,
  RADIOTOOLS_LOGGER_FORMAT,
  radioToolsActive,
  type LoggerFormat,
  type LoggerSettings,
  type ObjectStorage,
  type RadioToolsSettings,
} from '@audiostack/shared';
import { TestButton } from '../../components/TestButton.tsx';
import { formatAgo, formatBytes, formatCount, plural } from '../../lib/format.ts';
import { useStationRuntime } from '../../lib/live.tsx';
import type { Tone } from '../../lib/state.ts';
import { StatusBadge } from '../../ui/Badge.tsx';
import { Field, Select, TextInput, Toggle } from '../../ui/Field.tsx';
import { Alert, Card, CardHeader, Stat } from '../../ui/misc.tsx';
import { useDraft } from './draft.ts';

/** The hour that started most recently, as an example in the key preview. */
function topOfHour(): Date {
  const now = new Date();
  now.setMinutes(0, 0, 0);
  return now;
}

export function LoggerTab() {
  const { station, draft, update, errors, dirty } = useDraft();
  const runtime = useStationRuntime(station.id);
  const status = runtime?.logger;
  const logger = draft.logger;
  const storage = logger.storage;
  const set = (change: Partial<LoggerSettings>) => update((d) => ({ ...d, logger: { ...d.logger, ...change } }));
  const setStorage = (change: Partial<ObjectStorage>) => update((d) => ({ ...d, logger: { ...d.logger, storage: { ...d.logger.storage, ...change } } }));

  const info = CODEC_INFO[LOGGER_CODEC[logger.format]];
  const setFormat = (format: LoggerFormat) => {
    const next = CODEC_INFO[LOGGER_CODEC[format]];
    set({ format, bitrate: next.lossless ? 0 : next.bitrates.includes(logger.bitrate) ? logger.bitrate : next.defaultBitrate });
  };
  // Per hour: kbps * 3600 / 8 = kB. FLAC is roughly 60 % of 48 kHz 16-bit stereo PCM.
  const bytesPerHour = info.lossless ? 48000 * 2 * 2 * 0.6 * 3600 : logger.bitrate * 1000 * 450;
  const example = loggerObjectKey(storage.prefix, draft.slug || station.slug, topOfHour(), logger.format);

  const savedConfigured = loggerConfigured(station.logger);

  const radiotools = draft.radiotools;
  const setRadioTools = (change: Partial<RadioToolsSettings>) => update((d) => ({ ...d, radiotools: { ...d.radiotools, ...change } }));
  const onDemand = runtime?.onDemand;
  /** The connection works, but RadioTools asks for no recordings: only an engine that counts the shows says 0. */
  const noShows = onDemand?.shows === 0;
  const savedConnection = station.radiotools.url !== '' && station.radiotools.stationId !== '' && station.radiotools.token !== '';
  const radioToolsBadge: { tone: Tone; text: string } = !station.radiotools.enabled
    ? { tone: 'neutral', text: 'Off' }
    : !radioToolsActive(station) || !station.enabled
      ? { tone: 'warning', text: 'Waiting for the logger' }
      : onDemand?.lastError
        ? { tone: 'warning', text: 'Failing' }
        : noShows
          ? { tone: 'warning', text: 'No shows' }
          : { tone: 'good', text: 'Connected' };
  const badge: { tone: Tone; text: string } | null = !status
    ? null
    : status.writeError || (status.lastError && status.pendingFiles > 0)
      ? { tone: 'warning', text: status.writeError ? 'Cannot write' : 'Upload failing' }
      : status.recording
        ? { tone: 'good', text: 'Recording' }
        : station.logger.enabled && station.enabled
          ? { tone: 'warning', text: 'Not recording' }
          : { tone: 'neutral', text: 'Off' };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader
          title="Audio logger"
          description="Records what this station sends out, in one file per clock hour, and uploads every finished hour to S3-compatible object storage: AWS S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO and others."
          actions={badge ? <StatusBadge tone={badge.tone}>{badge.text}</StatusBadge> : null}
        />
        <div className="space-y-4 p-4">
          <Toggle
            label="Record this station"
            checked={logger.enabled}
            onChange={(enabled) => set({ enabled })}
            description={
              savedConfigured
                ? 'Switching recording on or off is applied live. The file of the current hour is finished and uploaded when you switch it off.'
                : 'Fill in the storage below first. Saving the storage the first time restarts the station once; after that, recording goes on and off without a restart.'
            }
          />
          {status?.writeError ? (
            <Alert tone="critical" title="The logger cannot write its file">
              {status.writeError}
            </Alert>
          ) : null}
          {status?.lastError && status.pendingFiles > 0 ? (
            <Alert tone="warning" title="The last upload failed">
              {status.lastError} {plural(status.pendingFiles, 'file')} ({formatBytes(status.pendingBytes)}) {status.pendingFiles === 1 ? 'waits' : 'wait'} on the server and are retried.
            </Alert>
          ) : null}
          {status && status.droppedFiles > 0 ? (
            <Alert tone="critical" title="Recordings were lost">
              Since the engine started, {plural(status.droppedFiles, 'hour file')} had to be deleted without upload, because too many were waiting on the server. Fix the storage settings, or raise LOGGER_BACKLOG_MB in .env.
            </Alert>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Format" hint={radiotools.enabled && logger.format !== RADIOTOOLS_LOGGER_FORMAT ? 'Changing the format restarts the station. RadioTools needs MP3.' : 'Changing the format restarts the station.'}>
              <Select value={logger.format} onChange={setFormat} options={LOGGER_FORMATS.map((f) => ({ value: f, label: LOGGER_FILE_INFO[f].label }))} />
            </Field>
            <Field label="Bitrate" hint={`About ${formatBytes(bytesPerHour)} per hour.`} error={errors['logger.bitrate']}>
              {info.lossless ? (
                <Select value={0} onChange={() => undefined} options={[{ value: 0, label: 'Lossless' }]} disabled />
              ) : (
                <Select value={logger.bitrate} onChange={(bitrate) => set({ bitrate })} options={info.bitrates.map((b) => ({ value: b, label: `${b} kbps` }))} />
              )}
            </Field>
          </div>
          {status && savedConfigured ? (
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 border-t border-line pt-4 sm:grid-cols-4">
              <Stat label="Now writing" title="File of the current hour, on the server">
                {status.recording ? 'This hour' : 'Nothing'}
              </Stat>
              <Stat label="Waiting for upload" title="Finished hours on the server that are not uploaded yet">
                {status.pendingFiles === 0 ? 'None' : `${formatCount(status.pendingFiles)} (${formatBytes(status.pendingBytes)})`}
              </Stat>
              <Stat label="Uploaded" title="Files uploaded since the engine started">
                {formatCount(status.uploadedFiles)}
              </Stat>
              <Stat label="Last upload" title={status.lastUploadKey ?? undefined}>
                {status.lastUploadAt ? formatAgo(status.lastUploadAt) : 'Not yet'}
              </Stat>
            </dl>
          ) : null}
        </div>
      </Card>

      <Card>
        <CardHeader
          title="Storage"
          description="Where the hour files go. Use a key for this bucket only. It has to write; with the RadioTools connection below, let it list and read as well. Files stay on the server until they are uploaded."
        />
        <div className="space-y-4 p-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Endpoint" hint="Leave empty for AWS S3. For R2: https://<account id>.r2.cloudflarestorage.com" error={errors['logger.storage.endpoint']}>
              <TextInput type="url" value={storage.endpoint} onChange={(endpoint) => setStorage({ endpoint: endpoint.trim() })} placeholder="https://s3.eu-central-1.amazonaws.com" spellCheck={false} />
            </Field>
            <Field label="Region" hint='"auto" for R2. AWS needs the region of the bucket.' error={errors['logger.storage.region']}>
              <TextInput value={storage.region} onChange={(region) => setStorage({ region: region.trim() })} placeholder="auto" mono spellCheck={false} />
            </Field>
            <Field label="Bucket" error={errors['logger.storage.bucket']}>
              <TextInput value={storage.bucket} onChange={(bucket) => setStorage({ bucket: bucket.trim() })} placeholder="radio-logger" mono spellCheck={false} autoComplete="off" />
            </Field>
            <Field label="Folder" hint="Optional. Put in front of every file name." error={errors['logger.storage.prefix']}>
              <TextInput value={storage.prefix} onChange={(prefix) => setStorage({ prefix: prefix.trim() })} placeholder="archive/" mono spellCheck={false} />
            </Field>
            <Field label="Access key ID" error={errors['logger.storage.accessKeyId']}>
              <TextInput value={storage.accessKeyId} onChange={(accessKeyId) => setStorage({ accessKeyId: accessKeyId.trim() })} mono spellCheck={false} autoComplete="off" />
            </Field>
            <Field label="Secret access key" error={errors['logger.storage.secretAccessKey']}>
              <TextInput type="password" value={storage.secretAccessKey} onChange={(secretAccessKey) => setStorage({ secretAccessKey: secretAccessKey.trim() })} mono spellCheck={false} autoComplete="new-password" />
            </Field>
          </div>
          <Toggle
            label="Bucket name in the host name"
            checked={storage.virtualHostedStyle}
            onChange={(virtualHostedStyle) => setStorage({ virtualHostedStyle })}
            description="https://bucket.endpoint/file instead of https://endpoint/bucket/file. Turn on for AWS S3 and when the provider asks for virtual-hosted-style requests."
          />
          <div className="border-t border-line pt-4 text-[13px] text-ink-3">
            Files are named after the hour they start, in the server's time zone:
            <code className="mt-1 block break-all font-mono text-ink-2">{example}</code>
            A file starts at the top of every hour, and also when recording starts or the station restarts.
          </div>
          <div className="border-t border-line pt-4">
            <TestButton
              path={`/stations/${station.id}/logger/test`}
              label="Test upload"
              disabled={dirty || !savedConfigured}
              disabledHint={dirty ? 'Save first. The test uses the saved settings.' : 'Fill in and save the storage to test it.'}
              okText="A test file was written to the bucket."
            />
          </div>
        </div>
      </Card>

      <Card>
        <CardHeader
          title="RadioTools"
          description="Adds the recording of every aired broadcast to RadioTools as its on-demand recording, for the shows that ask for it there. The recording is cut from the hour files above, and arrives unpublished: someone at the station publishes it in RadioTools."
          actions={<StatusBadge tone={radioToolsBadge.tone}>{radioToolsBadge.text}</StatusBadge>}
        />
        <div className="space-y-4 p-4">
          <Toggle
            label="Add recordings to RadioTools"
            checked={radiotools.enabled}
            onChange={(enabled) => setRadioTools({ enabled })}
            description="An addition to the logger: it works while the logger records this station in MP3 and has its storage set up. Applied live. Hour files that a broadcast still needs stay on the server after their upload, until its recording is in RadioTools. Files that are gone from the server are read from the storage above."
          />
          {errors['radiotools.enabled'] ? (
            <Alert tone="warning" title="The logger is not ready for this">
              {errors['radiotools.enabled']}.
            </Alert>
          ) : radiotools.enabled && !logger.enabled ? (
            <Alert tone="warning" title="The logger is off">
              Nothing is added to RadioTools while "Record this station" is off.
            </Alert>
          ) : null}
          {onDemand?.lastError ? (
            <Alert tone="warning" title="The last attempt failed">
              {onDemand.lastError}. It is tried again.
            </Alert>
          ) : null}
          {noShows ? (
            <Alert tone="warning" title="No show has automatic recordings on">
              Nothing is added to RadioTools until a show asks for it. In RadioTools, go to Planning › On demand and tick the shows under Automatic recordings. It can take five minutes before a change there shows here.
            </Alert>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Address" hint="Where your station signs in to RadioTools." error={errors['radiotools.url']}>
              <TextInput type="url" value={radiotools.url} onChange={(url) => setRadioTools({ url: url.trim() })} placeholder="https://app.radiotools.example" spellCheck={false} />
            </Field>
            <Field label="Station ID" hint="The id of the station in RadioTools." error={errors['radiotools.stationId']}>
              <TextInput
                value={radiotools.stationId}
                onChange={(stationId) => setRadioTools({ stationId: stationId.trim().toLowerCase() })}
                placeholder="00000000-0000-0000-0000-000000000000"
                mono
                spellCheck={false}
                autoComplete="off"
              />
            </Field>
            <div className="sm:col-span-2">
              <Field
                label="Token"
                hint="A credential from Settings › Credentials in RadioTools, with the scopes schedule:read, schedule:write, content:read and content:write. Leave publish:write out."
                error={errors['radiotools.token']}
              >
                <TextInput type="password" value={radiotools.token} onChange={(token) => setRadioTools({ token: token.trim() })} mono spellCheck={false} autoComplete="new-password" />
              </Field>
            </div>
          </div>
          {onDemand ? (
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 border-t border-line pt-4 sm:grid-cols-4">
              <Stat label="Planning read" title="When RadioTools' planning was last read">
                {onDemand.scheduleReadAt ? formatAgo(onDemand.scheduleReadAt) : 'Not yet'}
              </Stat>
              {typeof onDemand.shows === 'number' ? (
                <Stat label="Shows" title="Shows with automatic recordings on in RadioTools, when the planning was last read">
                  {onDemand.shows === 0 ? 'None' : formatCount(onDemand.shows)}
                </Stat>
              ) : null}
              <Stat label="Waiting" title="Broadcasts that are over or on air and still have to get their recording">
                {onDemand.waiting === 0 ? 'None' : plural(onDemand.waiting, 'broadcast')}
              </Stat>
              <Stat label="Added" title="Recordings added since the engine started">
                {formatCount(onDemand.attached)}
              </Stat>
              <Stat label="Last added" title={onDemand.lastAttachedTitle ?? undefined}>
                {onDemand.lastAttachedAt ? formatAgo(onDemand.lastAttachedAt) : 'Not yet'}
              </Stat>
              <Stat label="Kept for RadioTools" title="Hour files that are uploaded already and stay on the server for a broadcast that still needs them">
                {onDemand.keptFiles === 0 ? 'None' : `${formatCount(onDemand.keptFiles)} (${formatBytes(onDemand.keptBytes)})`}
              </Stat>
            </dl>
          ) : null}
          <div className="border-t border-line pt-4 text-[13px] text-ink-3">
            A broadcast gets its recording a few minutes after it ends. One with more than a minute of audio missing gets none, and neither does one over six hours or 500 MB; the reason appears under Events. A broadcast that already has
            a recording in RadioTools keeps it.
          </div>
          <div className="border-t border-line pt-4">
            <TestButton
              path={`/stations/${station.id}/radiotools/test`}
              label="Test connection"
              disabled={dirty || !savedConnection}
              disabledHint={dirty ? 'Save first. The test uses the saved settings.' : 'Fill in and save the address, the station id and the token to test them.'}
              okText="RadioTools answered with the station's planning."
            />
          </div>
        </div>
      </Card>
    </div>
  );
}
