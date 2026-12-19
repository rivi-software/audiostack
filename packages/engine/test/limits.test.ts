import { describe, expect, test } from 'bun:test';
import { LISTENER_CHECK_PATH, newStationInput, StationSchema, type Station } from '@audiostack/shared';
import { answerListenerCheck, ListenerLimits } from '../src/limits.ts';

function station(id: string, maxListeners: number, change?: (s: Station) => void): Station {
  const now = new Date().toISOString();
  const parsed = StationSchema.parse({ ...newStationInput(id, id, 9000), id, slug: id, maxListeners, fallback: null, metadataToken: 't', createdAt: now, updatedAt: now });
  change?.(parsed);
  return parsed;
}

/** Limits over a made-up Icecast and HLS server, with a clock the test moves. */
function setup() {
  const world = {
    time: 1_000_000,
    /** What Icecast would report. Null: Icecast cannot be asked. */
    icecast: new Map<string, number>() as Map<string, number> | null,
    hls: new Map<string, number>(),
    reads: 0,
  };
  const limits = new ListenerLimits({
    icecastCounts: async () => {
      world.reads += 1;
      return world.icecast ? new Map(world.icecast) : null;
    },
    hlsSessions: (stationId) => world.hls.get(stationId) ?? 0,
    now: () => world.time,
  });
  /** One listener asks for a mount of the station, the way Icecast asks the engine. */
  const icecastListener = async (s: Station): Promise<boolean> => {
    await limits.refresh(s);
    return limits.admitIcecast(s);
  };
  return { world, limits, icecastListener };
}

describe('listener limits', () => {
  test('a station without a limit always has room', async () => {
    const { world, limits, icecastListener } = setup();
    const open = station('open01', 0);
    world.icecast?.set('/open01.mp3', 5000);
    world.hls.set('open01', 5000);
    expect(await icecastListener(open)).toBe(true);
    expect(limits.hasRoom(open)).toBe(true);
  });

  test('counts every mount, emergency copies and HLS sessions of the station, and nothing else', async () => {
    const { world, limits } = setup();
    const s = station('alpha1', 100);
    world.icecast = new Map([
      ['/alpha1.mp3', 10],
      ['/alpha1.aac', 5],
      // Listeners hearing an emergency copy while the station restarts.
      ['fallback-/fallback/alpha1-stream0aa-mp3-192-48000-2-v1.mp3', 3],
      // Another station whose id starts the same way.
      ['fallback-/fallback/alpha12-stream0aa-mp3-192-48000-2-v1.mp3', 40],
      ['/other.mp3', 70],
    ]);
    world.hls.set('alpha1', 4);
    world.hls.set('other1', 9);
    await limits.refresh(s);
    expect(limits.count(s)).toBe(22);
  });

  test('lets listeners in up to the limit and turns the next one away', async () => {
    const { world, limits, icecastListener } = setup();
    const s = station('alpha1', 3);
    world.icecast?.set('/alpha1.mp3', 1);
    world.hls.set('alpha1', 1);
    expect(await icecastListener(s)).toBe(true);
    // The third place is taken now, although Icecast has not counted that listener yet.
    expect(limits.hasRoom(s)).toBe(false);
    expect(await icecastListener(s)).toBe(false);
    expect(await icecastListener(s)).toBe(false);
    expect(limits.annotate({ version: '', startedAt: '', revision: 1, liquidsoapVersion: null, fallbackCopies: [], stations: [
      { stationId: 'alpha1', state: 'running', pid: 1, startedAt: null, restarts: 0, error: null, runningHash: null, desiredHash: null, live: null },
      { stationId: 'bravo2', state: 'running', pid: 2, startedAt: null, restarts: 0, error: null, runningHash: null, desiredHash: null, live: null },
    ] }).stations.map((r) => r.refusedListeners)).toEqual([2, 0]);
  });

  test('a burst of listeners cannot slip past the limit between two looks at Icecast', async () => {
    const { world, icecastListener } = setup();
    const s = station('alpha1', 10);
    const answers = await Promise.all(Array.from({ length: 25 }, () => icecastListener(s)));
    expect(answers.filter(Boolean).length).toBe(10);
    expect(world.reads).toBe(1);
  });

  test('a listener who was let in is not counted twice once Icecast reports them', async () => {
    const { world, limits, icecastListener } = setup();
    const s = station('alpha1', 2);
    expect(await icecastListener(s)).toBe(true);
    world.icecast?.set('/alpha1.mp3', 1);
    world.time += 3000;
    await limits.refresh(s);
    expect(limits.count(s)).toBe(1);
    expect(await icecastListener(s)).toBe(true);
    expect(await icecastListener(s)).toBe(false);
  });

  test('room comes back when listeners leave', async () => {
    const { world, limits, icecastListener } = setup();
    const s = station('alpha1', 2);
    world.icecast?.set('/alpha1.mp3', 2);
    expect(await icecastListener(s)).toBe(false);
    world.icecast?.set('/alpha1.mp3', 1);
    world.time += 1500;
    expect(await icecastListener(s)).toBe(true);
    expect(limits.hasRoom(s)).toBe(false);
  });

  test('asks Icecast at most once a second', async () => {
    const { world, icecastListener } = setup();
    const s = station('alpha1', 1000);
    for (let i = 0; i < 20; i++) {
      await icecastListener(s);
      world.time += 100;
    }
    expect(world.reads).toBe(2);
  });

  test('when Icecast cannot be asked, its listeners get in and HLS is still held to the limit', async () => {
    const { world, limits, icecastListener } = setup();
    const s = station('alpha1', 2);
    world.icecast = null;
    world.hls.set('alpha1', 2);
    expect(await icecastListener(s)).toBe(true);
    expect(await icecastListener(s)).toBe(true);
    await limits.refresh(s);
    expect(limits.hasRoom(s)).toBe(false);
  });

  test('counts that cannot be renewed are used for a short while, then dropped', async () => {
    const { world, icecastListener } = setup();
    const s = station('alpha1', 2);
    world.icecast?.set('/alpha1.mp3', 2);
    expect(await icecastListener(s)).toBe(false);
    world.icecast = null;
    world.time += 5000;
    expect(await icecastListener(s)).toBe(false);
    world.time += 20_000;
    expect(await icecastListener(s)).toBe(true);
  });

  test('a station with only HLS does not ask Icecast at all', async () => {
    const { world, limits } = setup();
    const s = station('alpha1', 2, (x) => (x.streams = x.streams.filter((stream) => stream.output === 'hls')));
    world.hls.set('alpha1', 1);
    await limits.refresh(s);
    expect(world.reads).toBe(0);
    expect(limits.hasRoom(s)).toBe(true);
    world.hls.set('alpha1', 2);
    expect(limits.hasRoom(s)).toBe(false);
  });
});

describe('listener check for Icecast', () => {
  const limited = station('alpha1', 1);
  const open = station('bravo2', 0);
  const account = { username: 'icecast', password: 'secret' };
  const engine = {
    listenerCheck: account as typeof account | undefined,
    stationByMount: (mount: string) => [limited, open].find((s) => s.streams.some((x) => x.mount === mount)),
  };
  const ask = (limits: ListenerLimits, mount: string, init: { password?: string; action?: string; method?: string } = {}) =>
    answerListenerCheck(
      new Request(`http://engine:9100${LISTENER_CHECK_PATH}`, {
        method: init.method ?? 'POST',
        headers: {
          Authorization: `Basic ${btoa(`icecast:${init.password ?? 'secret'}`)}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        // The form Icecast-KH kh23 sends.
        body: init.method === 'GET' ? undefined : new URLSearchParams({ action: init.action ?? 'listener_add', port: '8000', client: '31', server: 'localhost', mount, user: '', pass: '', ip: '192.0.2.7', agent: 'VLC', referer: '', listeners: '0' }).toString(),
      }),
      engine,
      limits,
    );

  test('says yes while there is room and "403 Station is full" after that', async () => {
    const { limits } = setup();
    const first = await ask(limits, '/alpha1.mp3');
    expect(first.status).toBe(200);
    expect(first.headers.get('icecast-auth-user')).toBe('1');
    // A query string the listener sent comes along with the mount.
    const second = await ask(limits, '/alpha1.aac?utm_source=app');
    expect(second.status).toBe(200);
    expect(second.headers.get('icecast-auth-user')).toBeNull();
    expect(second.headers.get('icecast-auth-message')).toBe('403 Station is full');
  });

  test('says yes for stations without a limit, unknown mounts and other questions', async () => {
    const { world, limits } = setup();
    world.icecast?.set('/alpha1.mp3', 50);
    expect((await ask(limits, '/bravo2.mp3')).headers.get('icecast-auth-user')).toBe('1');
    expect((await ask(limits, '/nobody.mp3')).headers.get('icecast-auth-user')).toBe('1');
    expect((await ask(limits, '/alpha1.mp3', { action: 'listener_remove' })).headers.get('icecast-auth-user')).toBe('1');
    expect(world.reads).toBe(0);
  });

  test('answers only to Icecast', async () => {
    const { limits } = setup();
    expect((await ask(limits, '/alpha1.mp3', { password: 'wrong' })).status).toBe(401);
    expect((await ask(limits, '/alpha1.mp3', { method: 'GET' })).status).toBe(401);
    engine.listenerCheck = undefined;
    expect((await ask(limits, '/alpha1.mp3')).status).toBe(401);
    engine.listenerCheck = account;
  });
});
