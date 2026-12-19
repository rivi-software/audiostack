import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_POSTHOG, newStationInput } from '@audiostack/shared';

// PostHog used to be one global setting. An installation from that time must
// keep sending after the update: every station it has takes the old setting over.

const dataDir = mkdtempSync(join(tmpdir(), 'audiostack-upgrade-'));
Object.assign(process.env, { DATA_DIR: dataDir, ENGINE_TOKEN: 't', ICECAST_SOURCE_PASSWORD: 's', ICECAST_ADMIN_PASSWORD: 'a' });

const GLOBAL = { enabled: true, host: 'https://us.i.posthog.com', apiKey: 'phc_installation', sendIp: false, rotateIdsDaily: true, snapshotIntervalMin: 15, operationalEvents: false };

/** A station as the version before this change stored it: without `posthog`. */
function oldConfig(name: string, slug: string, port: number): string {
  const { id, slug: _slug, posthog, ...rest } = newStationInput(name, slug, port);
  return JSON.stringify({ ...rest, fallback: null, metadataToken: 'token' });
}

// The database of that version: the two tables the update reads, at schema version 1.
const old = new Database(join(dataDir, 'audiostack.db'), { create: true });
old.exec(`
  CREATE TABLE stations (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, config TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  PRAGMA user_version = 1;
`);
const insert = old.query('INSERT INTO stations (id, slug, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
insert.run('alpha00001', 'alpha', oldConfig('Alpha', 'alpha', 9000), '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
insert.run('beta000001', 'beta', oldConfig('Beta', 'beta', 9001), '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
// A row nobody can read must not stop the update.
insert.run('broken0001', 'broken', '{not json', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z');
old.query('INSERT INTO kv (key, value) VALUES (?, ?)').run(
  'settings',
  JSON.stringify({ publicStreamUrl: '', srtHost: '', analytics: { pollIntervalSec: 15, retentionDays: 90, minSessionSec: 5 }, posthog: GLOBAL, alerts: { webhookUrl: '' } }),
);
old.close();

const { db } = await import('../src/db.ts');
const { listStations, createStation, updateStation } = await import('../src/stations.ts');
const { getSettings, saveSettings } = await import('../src/settings.ts');

test('a row that cannot be read is left as it was', () => {
  const remove = db.query('DELETE FROM stations WHERE id = ? RETURNING config');
  expect(remove.get('broken0001')).toEqual({ config: '{not json' });
});

test('existing stations take over the PostHog settings of the installation', () => {
  const stations = listStations();
  expect(stations.map((s) => s.slug)).toEqual(['alpha', 'beta']);
  for (const station of stations) expect(station.posthog).toEqual(GLOBAL);
});

test('a station created afterwards starts with PostHog off', () => {
  expect(createStation({ name: 'Gamma' }).posthog).toEqual(DEFAULT_POSTHOG);
});

test('stations are set apart from then on', () => {
  const [alpha] = listStations();
  const { fallback, metadataToken, createdAt, updatedAt, ...input } = alpha!;
  updateStation(alpha!.id, { ...input, posthog: { ...input.posthog, apiKey: 'phc_alpha_only' } });
  const after = listStations();
  expect(after.find((s) => s.slug === 'alpha')?.posthog.apiKey).toBe('phc_alpha_only');
  expect(after.find((s) => s.slug === 'beta')?.posthog.apiKey).toBe('phc_installation');
});

test('a station cannot switch PostHog on without a host and a key', () => {
  const beta = listStations().find((s) => s.slug === 'beta')!;
  const { fallback, metadataToken, createdAt, updatedAt, ...input } = beta;
  let refused: unknown;
  try {
    updateStation(beta.id, { ...input, posthog: { ...input.posthog, apiKey: '' } });
  } catch (err) {
    refused = err;
  }
  expect(refused).toMatchObject({ status: 400, fields: { 'posthog.apiKey': 'Required when PostHog is on' } });
  expect(listStations().find((s) => s.slug === 'beta')?.posthog.apiKey).toBe('phc_installation');
});

test('the global settings still load and save, without PostHog', () => {
  const settings = getSettings();
  expect(settings).not.toHaveProperty('posthog');
  expect(settings.analytics.retentionDays).toBe(90);
  expect(saveSettings({ ...settings, analytics: { ...settings.analytics, retentionDays: 30 } }).analytics.retentionDays).toBe(30);
});
