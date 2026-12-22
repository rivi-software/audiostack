import { config } from './config.ts';

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export class CommandError extends Error {
  constructor(
    message: string,
    readonly result: RunResult,
  ) {
    super(message);
  }
}

/** The last line a failed command wrote, which is usually the reason. */
export function lastLine(text: string): string {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines[lines.length - 1] ?? '';
}

/** Runs a command to completion and collects its output. */
export async function run(cmd: string[], env?: Record<string, string>): Promise<RunResult> {
  const proc = Bun.spawn(cmd, { env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
}

/** Like run(), but a non-zero exit becomes a CommandError. Returns stdout. */
export async function runOk(cmd: string[], env?: Record<string, string>): Promise<string> {
  const result = await run(cmd, env);
  if (result.code !== 0) {
    throw new CommandError(lastLine(result.stderr) || lastLine(result.stdout) || `${cmd.slice(0, 3).join(' ')} exited with ${result.code}`, result);
  }
  return result.stdout;
}

export const docker = (args: string[], env?: Record<string, string>) => runOk([config.docker, ...args], env);
