import type { ApiError } from '@audiostack/shared';
import type { ZodError } from 'zod';

/** Thrown by handlers to answer with an error status. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly fields?: Record<string, string>,
  ) {
    super(message);
  }
}

export function json(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

export function errorResponse(status: number, message: string, fields?: Record<string, string>): Response {
  const body: ApiError = fields ? { error: message, fields } : { error: message };
  return json(body, status);
}

/** Field errors keyed by dotted path, the way the dashboard forms expect them. */
export function zodFields(error: ZodError): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const issue of error.issues) {
    const path = issue.path.join('.');
    if (!(path in fields)) fields[path] = issue.message;
  }
  return fields;
}

export function invalid(error: ZodError): HttpError {
  const fields = zodFields(error);
  const first = Object.entries(fields)[0];
  return new HttpError(400, first ? `${first[0] ? `${first[0]}: ` : ''}${first[1]}` : 'Invalid request', fields);
}

/** Largest JSON body. Only the emergency file upload needs more. */
export const MAX_JSON_BYTES = 1024 * 1024;

/** The whole request body, refused with 413 as soon as it passes `limit` bytes. */
export async function readBody(req: Request, limit: number): Promise<Uint8Array> {
  const tooLarge = () => new HttpError(413, `The request body is larger than ${Math.round(limit / 1024)} KB`);
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) throw tooLarge();
  if (!req.body) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req.body) {
    size += chunk.byteLength;
    if (size > limit) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readJson(req: Request): Promise<unknown> {
  const type = req.headers.get('content-type') ?? '';
  if (!type.includes('application/json')) throw new HttpError(415, 'Expected a JSON body');
  const body = await readBody(req, MAX_JSON_BYTES);
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw new HttpError(400, 'The request body is not valid JSON');
  }
}

export interface RequestContext {
  req: Request;
  url: URL;
  /** Named path parameters. */
  params: Record<string, string>;
  /** Address of the client, taking the reverse proxy into account. */
  ip: string;
  /** The client reached us over HTTPS. */
  secure: boolean;
}

type Handler<C> = (ctx: C) => Response | Promise<Response>;

interface Route<C> {
  method: string;
  /** The path as it was added, with its parameters unfilled. */
  path: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler<C>;
}

/** Minimal method + path router: "/api/stations/:id/logs". */
export class Router<C extends RequestContext> {
  private readonly routes: Route<C>[] = [];

  add(method: string, path: string, handler: Handler<C>): void {
    const keys: string[] = [];
    const pattern = new RegExp(
      `^${path.replace(/:([A-Za-z]+)/g, (_, key: string) => {
        keys.push(key);
        return '([^/]+)';
      })}$`,
    );
    this.routes.push({ method, path, pattern, keys, handler });
  }

  /** The handler for a request, or which methods the path allows. */
  match(method: string, pathname: string): { route: string; handler: Handler<C>; params: Record<string, string> } | { allowed: string[] } | null {
    const allowed: string[] = [];
    for (const route of this.routes) {
      const match = route.pattern.exec(pathname);
      if (!match) continue;
      if (route.method !== method) {
        allowed.push(route.method);
        continue;
      }
      const params: Record<string, string> = {};
      route.keys.forEach((key, i) => (params[key] = decodeURIComponent(match[i + 1] ?? '')));
      return { route: route.path, handler: route.handler, params };
    }
    return allowed.length > 0 ? { allowed } : null;
  }
}
