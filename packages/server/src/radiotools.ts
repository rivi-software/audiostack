import { describeRadioToolsError, RadioToolsClient, RadioToolsSchema, utcDate, type RadioToolsSettings, type TestResult } from '@audiostack/shared';

const TEST_TIMEOUT_MS = 20_000;

/**
 * Read today's planning from RadioTools with the station's connection. That
 * proves the address, the station id and the token, and that the token may
 * read the planning. Whether it may also upload and attach only shows when
 * the first recording is added: nothing is written here. A connection that
 * works while no show asks for its recordings passes with a warning.
 */
export async function testRadioTools(settings: RadioToolsSettings): Promise<TestResult> {
  const parsed = RadioToolsSchema.safeParse(settings);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid RadioTools settings' };
  if (!settings.url || !settings.stationId || !settings.token) {
    return { ok: false, error: 'Fill in the address, the station id and the token first' };
  }
  try {
    const today = utcDate(Date.now());
    const planning = await new RadioToolsClient(settings, { timeoutMs: TEST_TIMEOUT_MS }).planning(today, today);
    if (planning.autoOnDemandProgramIds.length === 0) {
      return { ok: true, warning: 'The connection works, but no show has automatic recordings on, so nothing is added. In RadioTools, go to Planning › On demand and tick the shows under Automatic recordings.' };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: describeRadioToolsError(err) };
  }
}
