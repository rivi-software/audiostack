import { describeRadioToolsError, RadioToolsClient, RadioToolsSchema, utcDate, type RadioToolsSettings, type TestResult } from '@audiostack/shared';

const TEST_TIMEOUT_MS = 20_000;

/**
 * Read today's planning from RadioTools with the station's connection. That
 * proves the address, the station id and the token, and that the token may
 * read the planning. Whether it may also upload and attach only shows when
 * the first recording is added: nothing is written here.
 */
export async function testRadioTools(settings: RadioToolsSettings): Promise<TestResult> {
  const parsed = RadioToolsSchema.safeParse(settings);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid RadioTools settings' };
  if (!settings.url || !settings.stationId || !settings.token) {
    return { ok: false, error: 'Fill in the address, the station id and the token first' };
  }
  try {
    const today = utcDate(Date.now());
    await new RadioToolsClient(settings, { timeoutMs: TEST_TIMEOUT_MS }).planning(today, today);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: describeRadioToolsError(err) };
  }
}
