import { timingSafeEqual } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { User } from '@audiostack/shared';
import { config } from './config.ts';
import { db } from './db.ts';
import { recordEvent } from './events.ts';
import { HttpError } from './http.ts';

const COOKIE = 'audiostack_session';
const SESSION_DAYS = 30;
const MAX_FAILURES = 8;
/** Per account; higher, so someone else's guessing locks a real user out less easily. */
const MAX_USER_FAILURES = 20;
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

export function getUser(userId: number): User | null {
  const row = db.query('SELECT * FROM users WHERE id = ?').get(userId) as UserRow | null;
  return row ? toUser(row) : null;
}

/**
 * Create an account. With `firstOnly`, only while no account exists: the check
 * and the insert are one statement, so two first-run requests cannot both win.
 */
export async function createUser(username: string, password: string, opts: { firstOnly?: boolean } = {}): Promise<User> {
  const taken = () => new HttpError(409, 'That user name is taken', { username: 'Already in use' });
  if (db.query('SELECT 1 FROM users WHERE username = ?').get(username)) throw taken();
  const hash = await Bun.password.hash(password);
  let row: UserRow | null;
  try {
    row = db
      .query(
        `INSERT INTO users (username, password_hash, created_at) SELECT ?, ?, ?
         WHERE ? = 0 OR NOT EXISTS (SELECT 1 FROM users) RETURNING *`,
      )
      .get(username, hash, new Date().toISOString(), opts.firstOnly ? 1 : 0) as UserRow | null;
  } catch (err) {
    // Another request took the name while the password was being hashed.
    if (err instanceof Error && /UNIQUE/i.test(err.message)) throw taken();
    throw err;
  }
  if (!row) throw new HttpError(409, 'Setup is already done. Log in instead.');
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

// ---------------------------------------------------------------------------
// Failed attempts, to slow down password and setup-code guessing. They are
// counted per client address (an IPv6 address by its /64, which one client
// usually has whole) and per user name, so neither many addresses nor a forged
// X-Forwarded-For gets around the limit for one account.
// ---------------------------------------------------------------------------

/** Most entries kept; the oldest go first. Bounds the memory an attacker can fill. */
const MAX_FAILURE_KEYS = 10_000;
const failures = new Map<string, number[]>();

export function addressKey(ip: string): string {
  const bare = ip.replace(/^::ffff:(?=\d+\.)/i, '');
  if (!bare.includes(':')) return `ip:${bare}`;
  // Expand "::" so the first four groups are the /64 prefix.
  const [head = '', tail = ''] = bare.split('::');
  const left = head ? head.split(':') : [];
  const right = bare.includes('::') ? (tail ? tail.split(':') : []) : [];
  const groups = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `ip6:${groups
    .slice(0, 4)
    .map((g) => g.toLowerCase().replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

function userKey(username: string): string {
  return `user:${username.toLowerCase()}`;
}

function recentFailures(key: string): number[] {
  const cutoff = Date.now() - FAILURE_WINDOW_MS;
  const recent = (failures.get(key) ?? []).filter((t) => t > cutoff);
  if (recent.length > 0) failures.set(key, recent);
  else failures.delete(key);
  return recent;
}

function addFailure(key: string, time: number): void {
  const list = recentFailures(key);
  // Re-insert, so Map order stays "least recently failed first" for the cap.
  failures.delete(key);
  failures.set(key, [...list, time]);
  while (failures.size > MAX_FAILURE_KEYS) {
    const oldest = failures.keys().next().value;
    if (oldest === undefined) break;
    failures.delete(oldest);
  }
}

function removeFailure(key: string, time: number): void {
  const list = failures.get(key);
  if (!list) return;
  const i = list.indexOf(time);
  if (i >= 0) list.splice(i, 1);
  if (list.length === 0) failures.delete(key);
}

/** Drop entries whose attempts are all older than the window (the hourly job). */
export function purgeLoginFailures(): void {
  for (const key of [...failures.keys()]) recentFailures(key);
}

/** Only for tests. */
export function resetLoginFailures(): void {
  failures.clear();
}

const TOO_MANY = 'Too many failed attempts. Try again in 15 minutes.';

// ---------------------------------------------------------------------------
// Setup code. Without SETUP_CODE in the environment, the first start makes
// one, prints it in the log and keeps it in the data folder, so the first
// visitor of a public dashboard cannot claim the admin account.
// ---------------------------------------------------------------------------

let generatedSetupCode = '';

function setupCodeFile(): string {
  return join(config.dataDir, 'setup-code');
}

function newSetupCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const raw = [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
}

/** The code the first account needs: SETUP_CODE, or the one made at start. */
export function setupCode(): string {
  return config.setupCode || generatedSetupCode;
}

/** Called at start: make a setup code when none is set and no account exists yet. */
export function prepareSetupCode(): void {
  if (config.setupCode !== '' || userCount() > 0) return;
  try {
    generatedSetupCode = readFileSync(setupCodeFile(), 'utf8').trim();
  } catch {
    // None yet.
  }
  if (!/^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(generatedSetupCode)) {
    generatedSetupCode = newSetupCode();
    writeFileSync(setupCodeFile(), `${generatedSetupCode}\n`, { mode: 0o600 });
  }
  console.log(`server: no SETUP_CODE is set. Setup code for the first account: ${generatedSetupCode} (also in ${setupCodeFile()})`);
}

/** After the first account exists the code is no longer needed. */
export function forgetSetupCode(): void {
  generatedSetupCode = '';
  rmSync(setupCodeFile(), { force: true });
}

/** Check the setup code of a first-run request. Wrong guesses count like failed logins. */
export function checkSetupCode(expected: string, given: unknown, ip: string): void {
  if (expected === '') return;
  const key = addressKey(ip);
  if (recentFailures(key).length >= MAX_FAILURES) throw new HttpError(429, TOO_MANY);
  // Codes are shown in groups; accept them with or without dashes and in any case.
  const normalize = (value: string) => value.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  const a = Buffer.from(normalize(typeof given === 'string' ? given : ''));
  const b = Buffer.from(normalize(expected));
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    addFailure(key, Date.now());
    throw new HttpError(403, 'Wrong setup code. It was shown at the end of the installation and is stored as SETUP_CODE in .env.', {
      setupCode: 'Wrong setup code',
    });
  }
}

/** A checked login: the user, and the password hash it was checked against. */
export interface LoginResult {
  user: User;
  passwordHash: string;
}

export async function login(username: string, password: string, ip: string): Promise<LoginResult> {
  const keys = [addressKey(ip), userKey(username)];
  const limits = [MAX_FAILURES, MAX_USER_FAILURES];
  // No event here: a refusal costs the client nothing, so it could flood the log.
  if (keys.some((key, i) => recentFailures(key).length >= limits[i]!)) throw new HttpError(429, TOO_MANY);
  // Count the attempt before the password is checked, so requests sent at the
  // same time cannot all pass the limit above. A success takes it back.
  const attempt = Date.now();
  for (const key of keys) addFailure(key, attempt);
  const row = db.query('SELECT * FROM users WHERE username = ?').get(username) as UserRow | null;
  // Verify against a dummy hash when the user is unknown, so both cases take equally long.
  const ok = await Bun.password.verify(password, row?.password_hash ?? DUMMY_HASH).catch(() => false);
  if (!row || !ok) {
    const name = username.slice(0, 60);
    recordEvent(null, 'info', 'login_failed', `Failed login as "${name}" from ${ip}`);
    if (recentFailures(keys[1]!).length === MAX_USER_FAILURES) {
      recordEvent(null, 'warning', 'login_blocked', `Logins as "${name}" are paused for 15 minutes after ${MAX_USER_FAILURES} failed attempts`);
    }
    throw new HttpError(401, 'Wrong user name or password');
  }
  for (const key of keys) removeFailure(key, attempt);
  failures.delete(keys[0]!);
  return { user: toUser(row), passwordHash: row.password_hash };
}

const DUMMY_HASH = await Bun.password.hash('audiostack-dummy-password');

/**
 * Start a session and return its cookie. With `passwordHash`, only while the
 * account still has that hash: a login checked against a password that was
 * changed in the meantime gets no session.
 */
export function startSession(userId: number, secure: boolean, passwordHash?: string): string {
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const now = Date.now();
  const expires = now + SESSION_DAYS * 86_400_000;
  const result = db
    .query(
      `INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
       SELECT ?, id, ?, ? FROM users WHERE id = ? AND (? IS NULL OR password_hash = ?)`,
    )
    .run(sha256(token), now, expires, userId, passwordHash ?? null, passwordHash ?? null);
  if (result.changes === 0) throw new HttpError(401, 'Wrong user name or password');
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
