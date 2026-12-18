/**
 * Turn schema issues into messages for form fields, keyed by dotted path
 * ("streams.0.mount"). The shared schemas carry their own wording for the
 * rules that are specific to this product; this only rewrites the generic
 * library messages ("Too small: expected number to be >=5") into plain ones.
 */
interface Issue {
  code?: string;
  path: PropertyKey[];
  message: string;
  origin?: string;
  format?: string;
  minimum?: number | bigint;
  maximum?: number | bigint;
}

function plain(issue: Issue): string {
  const { code, origin } = issue;
  if (code === 'too_small') {
    if (origin === 'string') return Number(issue.minimum) <= 1 ? 'This cannot be empty.' : `Use at least ${issue.minimum} characters.`;
    if (origin === 'array') return `Add at least ${issue.minimum}.`;
    return `Must be ${issue.minimum} or more.`;
  }
  if (code === 'too_big') {
    if (origin === 'string') return `Use at most ${issue.maximum} characters.`;
    if (origin === 'array') return `At most ${issue.maximum} are allowed.`;
    return `Must be ${issue.maximum} or less.`;
  }
  if (code === 'invalid_format' && issue.format === 'url') return 'Enter a full address that starts with https:// or http://.';
  if (code === 'invalid_type') return 'Enter a value.';
  if (code === 'invalid_union') return 'Enter a full address that starts with https:// or http://, or leave it empty.';
  return issue.message;
}

export function fieldErrors(issues: readonly Issue[]): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const issue of issues) {
    const path = issue.path.map(String).join('.');
    if (!(path in errors)) errors[path] = plain(issue);
  }
  return errors;
}
