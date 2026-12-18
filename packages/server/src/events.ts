import type { EventLevel, EventRecord } from '@audiostack/shared';
import { db } from './db.ts';

interface EventRow {
  id: number;
  time: number;
  station_id: string | null;
  level: EventLevel;
  type: string;
  message: string;
}

type Listener = (event: EventRecord) => void;
const listeners: Listener[] = [];

/** Called for every recorded event (alerts, PostHog). */
export function onEvent(listener: Listener): void {
  listeners.push(listener);
}

export function recordEvent(stationId: string | null, level: EventLevel, type: string, message: string): EventRecord {
  const time = Date.now();
  const row = db
    .query('INSERT INTO events (time, station_id, level, type, message) VALUES (?, ?, ?, ?, ?) RETURNING id')
    .get(time, stationId, level, type, message) as { id: number };
  const event: EventRecord = { id: row.id, time: new Date(time).toISOString(), stationId, level, type, message };
  console.log(`event: [${level}] ${stationId ?? 'system'} ${type}: ${message}`);
  for (const listener of listeners) {
    try {
      listener(event);
    } catch (err) {
      console.error('event listener failed:', err);
    }
  }
  return event;
}

export function listEvents(stationId: string | null, limit: number): EventRecord[] {
  const rows = (
    stationId
      ? db.query('SELECT * FROM events WHERE station_id = ? ORDER BY id DESC LIMIT ?').all(stationId, limit)
      : db.query('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(limit)
  ) as EventRow[];
  return rows.map((row) => ({
    id: row.id,
    time: new Date(row.time).toISOString(),
    stationId: row.station_id,
    level: row.level,
    type: row.type,
    message: row.message,
  }));
}

export function purgeEvents(olderThanMs: number): void {
  db.query('DELETE FROM events WHERE time < ?').run(Date.now() - olderThanMs);
}
