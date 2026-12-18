import { timingSafeEqual } from 'node:crypto';
import type { User } from '@audiostack/shared';
import { db } from './db.ts';
import { HttpError } from './http.ts';

const COOKIE = 'audiostack_session';
const SESSION_DAYS = 30;
const MAX_FAILURES = 8;
const FAILURE_WINDOW_MS = 15 * 60_000;

interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  created_at: string;
}

function toUser(row: UserRow): User {
  return { id: row.id, username: row.username, createdAt: row.created_at };
}

function sha256(text: string): string {
  return new Bun.CryptoHasher('sha256').update(text).digest('hex');
}

export function validateCredentials(username: unknown, password: unknown): { username: string; password: string } {
  if (typeof username !== 'string' || !/^[A-Za-z0-9._@-]{3,60}$/.test(username.trim())) {
    throw new HttpError(400, 'Use 3 to 60 letters, digits or . _ @ - for the user name', { username: 'Use 3 to 60 letters, digits or . _ @ -' });
  }
  return { username: username.trim(), password: validatePassword(password) };
}

export function validatePassword(password: unknown): string {
  if (typeof password !== 'string' || password.length < 10 || password.length > 200) {
    throw new HttpError(400, 'The password needs at least 10 characters', { password: 'At least 10 characters' });
  }
  return password;
}

export function userCount(): number {
  return (db.query('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
}

export function listUsers(): User[] {
  return (db.query('SELECT * FROM users ORDER BY username').all() as UserRow[]).map(toUser);
}

export async function createUser(username: string, password: string): Promise<User> {
  if (db.query('SELECT 1 FROM users WHERE username = ?').get(username)) {
    throw new HttpError(409, 'That user name is taken', { username: 'Already in use' });
  }
  const hash = await Bun.password.hash(password);
  const row = db
    .query('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?) RETURNING *')
    .get(username, hash, new Date().toISOString()) as UserRow;
  return toUser(row);
}

export async function setPassword(userId: number, password: string): Promise<void> {
  const hash = await Bun.password.hash(password);
  const result = db.query('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, userId);
  if (result.changes === 0) throw new HttpError(404, 'Unknown user');
  // Everyone using the old password is signed out.
  db.query('DELETE FROM sessions WHERE user_id = ?').run(userId);
}

export function deleteUser(userId: number): void {
  if (userCount() <= 1) throw new HttpError(409, 'The last account cannot be removed');
  const result = db.query('DELETE FROM users WHERE id = ?').run(userId);
  if (result.changes === 0) throw new HttpError(404, 'Unknown user');
}

// Failed logins per client address, to slow down password guessing.
const failures = new Map<string, number[]>();

function recentFailures(ip: string): number[] {
  const cutoff = Date.now() - FAILURE_WINDOW_MS;
  const recent = (failures.get(ip) ?? []).filter((t) => t > cutoff);
  if (recent.length > 0) failures.set(ip, recent);
  else failures.delete(ip);
  return recent;
}

/** Check the setup code of a first-run request. Wrong guesses count like failed logins. */
export function checkSetupCode(expected: string, given: unknown, ip: string): void {
  if (expected === '') return;
  if (recentFailures(ip).length >= MAX_FAILURES) {
    throw new HttpError(429, 'Too many failed attempts. Try again in 15 minutes.');
  }
  // Codes are shown in groups; accept them with or without dashes and in any case.
  const normalize = (value: string) => value.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  const a = Buffer.from(normalize(typeof given === 'string' ? given : ''));
  const b = Buffer.from(normalize(expected));
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    failures.set(ip, [...recentFailures(ip), Date.now()]);
    throw new HttpError(403, 'Wrong setup code. It was shown at the end of the installation and is stored as SETUP_CODE in .env.', {
      setupCode: 'Wrong setup code',
    });
  }
}

export async function login(username: string, password: string, ip: string): Promise<User> {
  if (recentFailures(ip).length >= MAX_FAILURES) {
    throw new HttpError(429, 'Too many failed attempts. Try again in 15 minutes.');
  }
  const row = db.query('SELECT * FROM users WHERE username = ?').get(username) as UserRow | null;
  // Verify against a dummy hash when the user is unknown, so both cases take equally long.
  const ok = await Bun.password.verify(password, row?.password_hash ?? DUMMY_HASH).catch(() => false);
  if (!row || !ok) {
    failures.set(ip, [...recentFailures(ip), Date.now()]);
    throw new HttpError(401, 'Wrong user name or password');
  }
  failures.delete(ip);
  return toUser(row);
}

const DUMMY_HASH = await Bun.password.hash('audiostack-dummy-password');

export function startSession(userId: number, secure: boolean): string {
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const now = Date.now();
  const expires = now + SESSION_DAYS * 86_400_000;
  db.query('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(sha256(token), userId, now, expires);
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86_400}${secure ? '; Secure' : ''}`;
}

function tokenFrom(req: Request): string | null {
  const header = req.headers.get('cookie') ?? '';
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === COOKIE) return rest.join('=');
  }
  return null;
}

export function currentUser(req: Request): User | null {
  const token = tokenFrom(req);
  if (!token) return null;
  const row = db
    .query('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?')
    .get(sha256(token), Date.now()) as UserRow | null;
  return row ? toUser(row) : null;
}

export function endSession(req: Request, secure: boolean): string {
  const token = tokenFrom(req);
  if (token) db.query('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  return `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;
}

export function purgeExpiredSessions(): void {
  db.query('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
}
