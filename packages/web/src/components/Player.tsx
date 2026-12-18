import { useCallback, useEffect, useRef, useState } from 'react';
import { cx } from '../lib/cx.ts';
import { IconPlay, IconSpinner, IconWarning } from '../ui/icons.ts';

type PlayerState = 'stopped' | 'connecting' | 'playing' | 'error';

/** Only one preview plays at a time: starting one stops the other. */
let stopCurrent: (() => void) | null = null;

export interface StreamPlayerProps {
  url: string;
  kind: 'icecast' | 'hls';
  /** What this plays, for the button name ("MP3 192"). */
  label: string;
}

/**
 * Listen-in button for a live stream. It connects only while playing, so an
 * idle dashboard never counts as a listener and never buffers in the background.
 */
export function StreamPlayer({ url, kind, label }: StreamPlayerProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const hlsRef = useRef<{ destroy: () => void } | null>(null);
  const [state, setState] = useState<PlayerState>('stopped');
  const [message, setMessage] = useState('');

  const stop = useCallback((next: PlayerState = 'stopped') => {
    hlsRef.current?.destroy();
    hlsRef.current = null;
    const audio = audioRef.current;
    if (audio) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
    setState(next);
  }, []);

  const fail = useCallback(
    (text: string) => {
      setMessage(text);
      stop('error');
    },
    [stop],
  );

  const play = useCallback(async () => {
    const audio = audioRef.current;
    if (!audio) return;
    stopCurrent?.();
    const stopThis = () => stop();
    stopCurrent = stopThis;
    setMessage('');
    setState('connecting');
    try {
      if (kind === 'hls' && !audio.canPlayType('application/vnd.apple.mpegurl')) {
        // Everything except Safari needs hls.js; load it only when someone presses play.
        const { default: Hls } = await import('hls.js/light');
        if (stopCurrent !== stopThis) return;
        if (!Hls.isSupported()) {
          fail('This browser cannot play HLS.');
          return;
        }
        const hls = new Hls({ enableWorker: true });
        hlsRef.current = hls;
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (!data.fatal) return;
          // The message on screen is short; the detail helps when someone opens the browser console.
          console.warn('HLS preview failed:', data.type, data.details, data.error?.message ?? '');
          fail(
            data.type === Hls.ErrorTypes.NETWORK_ERROR
              ? 'The playlist could not be loaded. Is the station running?'
              : data.details === Hls.ErrorDetails.MANIFEST_INCOMPATIBLE_CODECS_ERROR
                ? 'This browser cannot play the codecs of this stream. Try another browser.'
                : 'This stream could not be decoded.',
          );
        });
        hls.loadSource(url);
        hls.attachMedia(audio);
      } else {
        // A fresh query string keeps browsers from replaying a cached stream.
        audio.src = kind === 'icecast' ? `${url}${url.includes('?') ? '&' : '?'}preview=${Date.now()}` : url;
      }
      await audio.play();
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') return;
      if (stopCurrent === stopThis) fail(cause instanceof DOMException && cause.name === 'NotAllowedError' ? 'The browser blocked playback. Press play again.' : 'The stream could not be played. Is it on air and reachable from this computer?');
    }
  }, [fail, kind, stop, url]);

  // Stop when the URL changes or the player leaves the page.
  useEffect(() => {
    return () => {
      hlsRef.current?.destroy();
      hlsRef.current = null;
      const audio = audioRef.current;
      if (audio) {
        audio.pause();
        audio.removeAttribute('src');
      }
    };
  }, [url]);

  const active = state === 'playing' || state === 'connecting';
  const text = state === 'playing' ? 'Playing' : state === 'connecting' ? 'Connecting' : state === 'error' ? message : 'Listen';

  return (
    <div className="flex min-w-0 items-center gap-2">
      <button
        type="button"
        onClick={() => (active ? stop() : void play())}
        aria-label={active ? `Stop ${label}` : `Listen to ${label}`}
        aria-pressed={active}
        className={cx(
          'inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-[13px] font-medium transition-colors',
          active ? 'border-accent bg-accent/10 text-ink' : 'border-line-strong bg-raised text-ink hover:bg-hover',
        )}
      >
        {state === 'connecting' ? (
          <IconSpinner aria-hidden className="size-3.5 animate-spin" />
        ) : active ? (
          <span aria-hidden className="size-2.5 rounded-[2px] bg-ink" />
        ) : (
          <IconPlay aria-hidden className="size-3.5" />
        )}
        {active ? 'Stop' : 'Listen'}
      </button>
      <span role="status" className={cx('min-w-0 truncate text-[13px]', state === 'error' ? 'text-critical-ink' : 'text-ink-3')}>
        {state === 'error' ? (
          <span className="inline-flex items-center gap-1">
            <IconWarning aria-hidden className="size-3.5 shrink-0" />
            {text}
          </span>
        ) : state === 'stopped' ? (
          ''
        ) : (
          text
        )}
      </span>
      {/* biome-ignore lint/a11y/useMediaCaption: live radio has no captions */}
      <audio
        ref={audioRef}
        preload="none"
        onPlaying={() => setState('playing')}
        onWaiting={() => setState((s) => (s === 'playing' ? 'connecting' : s))}
        onEnded={() => stop()}
        onError={() => {
          if (audioRef.current?.getAttribute('src')) fail('The stream could not be played. Is it on air and reachable from this computer?');
        }}
        className="hidden"
      />
    </div>
  );
}
