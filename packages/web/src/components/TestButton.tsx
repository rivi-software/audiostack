import type { TestResult } from '@audiostack/shared';
import { useState } from 'react';
import { api, errorMessage } from '../lib/api.ts';
import { StatusBadge } from '../ui/Badge.tsx';
import { Button } from '../ui/Button.tsx';
import { IconSend, IconWarning } from '../ui/icons.ts';

/** A "send a test" button with its result shown next to it. */
export function TestButton({ path, label, disabled, disabledHint, okText }: { path: string; label: string; disabled: boolean; disabledHint: string; okText: string }) {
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
          result.ok && result.warning ? (
            <span className="inline-flex items-start gap-1 text-warning-ink">
              <IconWarning aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span className="break-words">{result.warning}</span>
            </span>
          ) : result.ok ? (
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
