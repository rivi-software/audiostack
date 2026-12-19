import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.ts';

const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE stations (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    config TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    time INTEGER NOT NULL,
    station_id TEXT,
    level TEXT NOT NULL,
    type TEXT NOT NULL,
    message TEXT NOT NULL
  );
  CREATE INDEX events_time ON events(time);
  CREATE TABLE listener_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    station_id TEXT NOT NULL,
    stream_id TEXT NOT NULL,
    protocol TEXT NOT NULL,
    codec TEXT NOT NULL,
    source_key TEXT NOT NULL,
    listener_hash TEXT NOT NULL,
    ip TEXT NOT NULL,
    user_agent TEXT NOT NULL,
    client TEXT NOT NULL,
    referrer TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    ended_at INTEGER,
    duration_sec INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX listener_sessions_open ON listener_sessions(source_key) WHERE ended_at IS NULL;
  CREATE INDEX listener_sessions_started ON listener_sessions(started_at);
  CREATE TABLE listener_stats (
    time INTEGER NOT NULL,
    station_id TEXT NOT NULL,
    stream_id TEXT NOT NULL,
    listeners INTEGER NOT NULL,
    PRIMARY KEY (time, station_id, stream_id)
  ) WITHOUT ROWID;
  `,
  // PostHog moved from the global settings to each station. Stations that
  // existed before keep sending to the project the installation used. The
  // old value stays in the settings row, where nothing reads it any more.
  `
  UPDATE stations
  SET config = json_set(config, '$.posthog', json((SELECT json_extract(value, '$.posthog') FROM kv WHERE key = 'settings')))
  WHERE CASE WHEN json_valid(config) THEN json_type(config, '$.posthog') IS NULL ELSE 0 END
    AND (SELECT CASE WHEN json_valid(value) THEN json_type(value, '$.posthog') END FROM kv WHERE key = 'settings') = 'object';
  `,
];

function open(): Database {
  mkdirSync(config.dataDir, { recursive: true });
  const database = new Database(join(config.dataDir, 'audiostack.db'), { create: true, strict: true });
  database.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const current = (database.query('PRAGMA user_version').get() as { user_version: number }).user_version;
  for (let version = current; version < MIGRATIONS.length; version++) {
    database.transaction(() => {
      database.exec(MIGRATIONS[version] ?? '');
      database.exec(`PRAGMA user_version = ${version + 1}`);
    })();
  }
  return database;
}

export const db = open();

export function kvGet(key: string): string | null {
  const row = db.query('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | null;
  return row?.value ?? null;
}

export function kvSet(key: string, value: string): void {
  db.query('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

/** A random value created once per installation and kept for good. */
export function kvSecret(key: string): string {
  const existing = kvGet(key);
  if (existing) return existing;
  const value = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
  kvSet(key, value);
  return value;
}
