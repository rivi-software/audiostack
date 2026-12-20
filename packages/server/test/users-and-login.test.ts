import { beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Test files share one process and its modules: when another file already
// opened the database, keep using its folder.
const dataDir = process.env.DATA_DIR ?? mkdtempSync(join(tmpdir(), 'audiostack-auth-'));
Object.assign(process.env, { DATA_DIR: dataDir, ENGINE_TOKEN: 't', ICECAST_SOURCE_PASSWORD: 's', ICECAST_ADMIN_PASSWORD: 'a', SETUP_CODE: '' });

const auth = await import('../src/auth.ts');
const { db } = await import('../src/db.ts');
const { HttpError, readBody, readJson } = await import('../src/http.ts');
const { redact } = await import('../src/routes.ts');

const PASSWORD = 'correct-horse-battery';

async function status(promise: Promise<unknown>): Promise<number> {
  try {
    await promise;
    return 200;
  } catch (err) {
    if (err instanceof HttpError) return err.status;
    throw err;
  }
}

beforeEach(() => {
  db.exec('DELETE FROM sessions; DELETE FROM users;');
  auth.resetLoginFailures();
});

test('first-run setup lets only one of two requests at the same time create an account', async () => {
  const results = await Promise.all([
    status(auth.createUser('first', PASSWORD, { firstOnly: true })),
    status(auth.createUser('second', PASSWORD, { firstOnly: true })),
  ]);
  expect(results.sort()).toEqual([200, 409]);
  expect(auth.userCount()).toBe(1);
});

test('without SETUP_CODE the first start makes a setup code, and it is gone after setup', () => {
  auth.prepareSetupCode();
  const code = auth.setupCode();
  expect(code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  expect(existsSync(join(dataDir, 'setup-code'))).toBe(true);
  expect(() => auth.checkSetupCode(code, 'WRONG-CODE-0000', '192.0.2.1')).toThrow();
  expect(() => auth.checkSetupCode(code, code.toLowerCase(), '192.0.2.1')).not.toThrow();
  // A restart before setup keeps the code that was printed.
  auth.prepareSetupCode();
  expect(auth.setupCode()).toBe(code);
  auth.forgetSetupCode();
  expect(auth.setupCode()).toBe('');
  expect(existsSync(join(dataDir, 'setup-code'))).toBe(false);
});

test('parallel wrong logins from one address cannot all pass the limit', async () => {
  await auth.createUser('admin', PASSWORD);
  const results = await Promise.all(Array.from({ length: 30 }, () => status(auth.login('admin', 'wrong-password-1', '192.0.2.10'))));
  expect(results.filter((s) => s === 401).length).toBe(8);
  expect(results.filter((s) => s === 429).length).toBe(22);
});

test('a user name is limited however many addresses guess at it', async () => {
  await auth.createUser('admin', PASSWORD);
  const results: number[] = [];
  for (let i = 0; i < 25; i++) results.push(await status(auth.login('admin', 'wrong-password-1', `198.51.100.${i}`)));
  expect(results.filter((s) => s === 401).length).toBe(20);
  expect(results.slice(20).every((s) => s === 429)).toBe(true);
});

test('addresses of one IPv6 /64 count together', () => {
  expect(auth.addressKey('2001:db8:1:2::1')).toBe(auth.addressKey('2001:0db8:0001:0002:ffff:1:2:3'));
  expect(auth.addressKey('2001:db8:1:2::1')).not.toBe(auth.addressKey('2001:db8:1:3::1'));
  expect(auth.addressKey('::ffff:192.0.2.1')).toBe(auth.addressKey('192.0.2.1'));
});

test('a successful login takes its attempt back', async () => {
  await auth.createUser('admin', PASSWORD);
  for (let i = 0; i < 7; i++) await status(auth.login('admin', 'wrong-password-1', '192.0.2.20'));
  expect(await status(auth.login('admin', PASSWORD, '192.0.2.20'))).toBe(200);
  expect(await status(auth.login('admin', 'wrong-password-1', '192.0.2.20'))).toBe(401);
});

test('a login checked against a password that changed meanwhile gets no session', async () => {
  const user = await auth.createUser('admin', PASSWORD);
  const { passwordHash } = await auth.login('admin', PASSWORD, '192.0.2.30');
  await auth.setPassword(user.id, 'another-password-2');
  expect(() => auth.startSession(user.id, false, passwordHash)).toThrow();
  expect((db.query('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n).toBe(0);
  expect(auth.startSession(user.id, false)).toContain('audiostack_session=');
});

test('JSON bodies are capped at 1 MB', async () => {
  const big = new Request('http://x/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: `"${'a'.repeat(1024 * 1024 + 10)}"` });
  expect(await status(readJson(big))).toBe(413);
  // Also when the length is not announced.
  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < 3; i++) controller.enqueue(new Uint8Array(512 * 1024));
      controller.close();
    },
  });
  expect(await status(readBody(new Request('http://x/', { method: 'POST', body: stream }), 1024 * 1024))).toBe(413);
  const small = new Request('http://x/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' });
  expect(await readJson(small)).toEqual({ a: 1 });
});

test('the script view hides every secret', () => {
  const script = 'let ICECAST_PASSWORD = "hackme123"\ncreate_input(passphrase="abcdefghijklmnop")';
  const out = redact(script, ['hackme123', 'abcdefghijklmnop', '']);
  expect(out).not.toContain('hackme123');
  expect(out).not.toContain('abcdefghijklmnop');
  expect(out).toContain('<hidden>');
});
