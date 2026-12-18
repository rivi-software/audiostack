import { newInput, newPassphrase, srtUrl, type Input } from '@audiostack/shared';
import { useState } from 'react';
import { Link } from 'wouter';
import { useData } from '../../lib/data.tsx';
import { Button, IconButton } from '../../ui/Button.tsx';
import { Field, NumberInput, TextInput, Toggle } from '../../ui/Field.tsx';
import { IconArrowDown, IconArrowUp, IconCable, IconDownload, IconEye, IconEyeOff, IconPlus, IconRefresh, IconTrash } from '../../ui/icons.ts';
import { Alert, Card, CopyField, EmptyState } from '../../ui/misc.tsx';
import { useDraft } from './draft.ts';

const MAX_INPUTS = 4;
/** Default SRT latency the Windows client starts with. */
const CLIENT_LATENCY_MS = 300;

function ConnectionDetails({ input, saved, host }: { input: Input; saved: boolean; host: string }) {
  const { station } = useDraft();
  const shownHost = host || 'your-server-address';
  return (
    <details className="group rounded-md border border-line bg-sunken/60">
      <summary className="cursor-pointer select-none rounded-md px-3 py-2 text-sm font-medium text-ink-2 hover:text-ink">Connection details for the studio</summary>
      <div className="space-y-3 border-t border-line p-3">
        <div className="grid gap-3 sm:grid-cols-3">
          <CopyField label="Host" value={shownHost} />
          <CopyField label="UDP port" value={String(input.port)} />
          <CopyField label="Passphrase" value={input.passphrase} secret />
        </div>
        <CopyField label="SRT address" value={srtUrl(shownHost, input.port, input.passphrase, CLIENT_LATENCY_MS)} secret />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          {saved ? (
            <a
              href={`/api/stations/${station.id}/inputs/${input.id}/client-config`}
              download
              className="inline-flex h-7 items-center gap-1 rounded-md border border-line-strong bg-raised px-2.5 text-[13px] font-medium text-ink hover:bg-hover"
            >
              <IconDownload aria-hidden className="size-4" />
              Download client config
            </a>
          ) : (
            <Button size="sm" icon={<IconDownload />} disabled>
              Download client config
            </Button>
          )}
          <p className="text-[13px] text-ink-3">
            {saved
              ? 'Import this file in AudioStack Link on the studio PC. Any SRT encoder works too: caller mode, MPEG-TS, with this passphrase.'
              : 'Save your changes first. The file is made from the saved settings.'}
          </p>
        </div>
      </div>
    </details>
  );
}

function PassphraseField({ value, onChange, error }: { value: string; onChange: (value: string) => void; error?: string }) {
  const [shown, setShown] = useState(false);
  return (
    <Field label="Passphrase" hint="10 to 79 characters. The studio encoder must use the same one." error={error}>
      <div className="flex gap-1">
        <TextInput type={shown ? 'text' : 'password'} value={value} onChange={onChange} mono autoComplete="off" spellCheck={false} />
        <IconButton label={shown ? 'Hide passphrase' : 'Show passphrase'} onClick={() => setShown((v) => !v)} aria-pressed={shown}>
          {shown ? <IconEyeOff /> : <IconEye />}
        </IconButton>
        <IconButton
          label="Generate a new passphrase"
          onClick={() => {
            onChange(newPassphrase());
            setShown(true);
          }}
        >
          <IconRefresh />
        </IconButton>
      </div>
    </Field>
  );
}

export function InputsTab() {
  const { station, draft, update, errors } = useDraft();
  const { system } = useData();
  const ports = system?.srtPorts ?? null;
  const host = system?.srtHost ?? '';

  // Ports taken by other stations: everything in use minus what this station has saved.
  const ownSaved = new Set(station.inputs.map((input) => input.port));
  const takenElsewhere = new Set((system?.usedSrtPorts ?? []).filter((port) => !ownSaved.has(port)));
  const draftPorts = new Set(draft.inputs.map((input) => input.port));

  const nextFreePort = (): number | null => {
    if (!ports) return null;
    for (let port = ports.min; port <= ports.max; port += 1) {
      if (!takenElsewhere.has(port) && !draftPorts.has(port)) return port;
    }
    return null;
  };
  const freePort = nextFreePort();

  const setInput = (index: number, change: Partial<Input>) =>
    update((d) => ({ ...d, inputs: d.inputs.map((input, i) => (i === index ? { ...input, ...change } : input)) }));
  const move = (index: number, delta: number) =>
    update((d) => {
      const inputs = [...d.inputs];
      const target = index + delta;
      const a = inputs[index];
      const b = inputs[target];
      if (!a || !b) return d;
      inputs[index] = b;
      inputs[target] = a;
      return { ...d, inputs };
    });
  const add = () => {
    if (freePort === null) return;
    const name = draft.inputs.length === 0 ? 'Studio' : draft.inputs.length === 1 ? 'Backup' : `Input ${draft.inputs.length + 1}`;
    update((d) => ({ ...d, inputs: [...d.inputs, newInput(name, freePort)] }));
  };

  const portProblem = (port: number): string | undefined => {
    if (ports && (port < ports.min || port > ports.max)) return `Use a port from ${ports.min} to ${ports.max}. Only this range is open on the server.`;
    if (takenElsewhere.has(port)) return 'This port is used by another station.';
    return undefined;
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-2xl text-sm text-ink-2">
          Each input waits for one studio encoder to connect over SRT. Inputs are tried in this order: the first one that is connected and sending audio is on air. Put your main studio first and
          a backup second.
        </p>
        <Button icon={<IconPlus />} onClick={add} disabled={draft.inputs.length >= MAX_INPUTS || freePort === null}>
          Add input
        </Button>
      </div>

      {!host ? (
        <Alert tone="info">
          The server address for studios is not set, so the connection details below are incomplete.{' '}
          <Link href="/settings" className="font-medium underline">
            Set the SRT host in Settings
          </Link>
          .
        </Alert>
      ) : null}
      {freePort === null && ports && draft.inputs.length < MAX_INPUTS ? (
        <Alert tone="warning">All SRT ports ({ports.min} to {ports.max}) are in use. Free one up or widen the port range in the server configuration.</Alert>
      ) : null}
      {errors.inputs ? <Alert tone="critical">{errors.inputs}</Alert> : null}

      {draft.inputs.length === 0 ? (
        <Card>
          <EmptyState icon={<IconCable />} title="No inputs">
            Without an input only the emergency file can be on air.
          </EmptyState>
        </Card>
      ) : (
        <ol className="space-y-3">
          {draft.inputs.map((input, index) => {
            const saved = station.inputs.find((i) => i.id === input.id);
            const unchanged = saved !== undefined && saved.port === input.port && saved.passphrase === input.passphrase && saved.name === input.name;
            return (
              <Card as="li" key={input.id}>
                <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
                  <span className="nums inline-flex size-6 items-center justify-center rounded-full bg-sunken text-xs font-semibold text-ink-2" title={`Priority ${index + 1}`}>
                    {index + 1}
                  </span>
                  <h3 className="min-w-0 flex-1 truncate text-[15px]">{input.name || 'Unnamed input'}</h3>
                  <Toggle compact label={`${input.name || 'Input'} enabled`} checked={input.enabled} onChange={(enabled) => setInput(index, { enabled })} />
                  <IconButton label="Move up (higher priority)" size="sm" disabled={index === 0} onClick={() => move(index, -1)}>
                    <IconArrowUp />
                  </IconButton>
                  <IconButton label="Move down (lower priority)" size="sm" disabled={index === draft.inputs.length - 1} onClick={() => move(index, 1)}>
                    <IconArrowDown />
                  </IconButton>
                  <IconButton label={`Remove ${input.name || 'input'}`} size="sm" onClick={() => update((d) => ({ ...d, inputs: d.inputs.filter((_, i) => i !== index) }))}>
                    <IconTrash />
                  </IconButton>
                </div>
                <div className="space-y-4 p-4">
                  <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_9rem]">
                    <Field label="Name" error={errors[`inputs.${index}.name`]}>
                      <TextInput value={input.name} onChange={(name) => setInput(index, { name })} maxLength={60} />
                    </Field>
                    <Field label="UDP port" error={errors[`inputs.${index}.port`] ?? portProblem(input.port)}>
                      <NumberInput value={input.port} onChange={(port) => setInput(index, { port: Math.round(port) })} min={ports?.min} max={ports?.max} step={1} />
                    </Field>
                  </div>
                  <PassphraseField value={input.passphrase} onChange={(passphrase) => setInput(index, { passphrase })} error={errors[`inputs.${index}.passphrase`]} />
                  <ConnectionDetails input={input} saved={unchanged} host={host} />
                </div>
              </Card>
            );
          })}
        </ol>
      )}
    </div>
  );
}
