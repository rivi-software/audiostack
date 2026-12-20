/** Reading and changing one value in a .env file, keeping everything else as it is. */

const line = (key: string) => new RegExp(`^[ \\t]*(?:export[ \\t]+)?${key}[ \\t]*=(.*)$`, 'm');

/** The value of `key`, without quotes, or null when the file does not set it. */
export function getEnvValue(text: string, key: string): string | null {
  const match = line(key).exec(text);
  if (!match) return null;
  const raw = (match[1] ?? '').trim();
  const quoted = /^(['"])(.*)\1$/.exec(raw);
  if (quoted) return quoted[2] ?? '';
  // An unquoted value ends at a comment.
  return raw.replace(/\s+#.*$/, '');
}

/** The file with `key` set to `value`: the first line that sets it is replaced, or a line is added. */
export function setEnvValue(text: string, key: string, value: string): string {
  if (!/^[A-Za-z0-9._:/-]*$/.test(value)) throw new Error(`Refusing to write ${key}=${value}`);
  const pattern = line(key);
  if (pattern.test(text)) return text.replace(pattern, `${key}=${value}`);
  const sep = text === '' || text.endsWith('\n') ? '' : '\n';
  return `${text}${sep}${key}=${value}\n`;
}
