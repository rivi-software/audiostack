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

export async function readJson(req: Request): Promise<unknown> {
  const type = req.headers.get('content-type') ?? '';
  if (!type.includes('application/json')) throw new HttpError(415, 'Expected a JSON body');
  try {
    return await req.json();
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
    this.routes.push({ method, pattern, keys, handler });
  }

  /** The handler for a request, or which methods the path allows. */
  match(method: string, pathname: string): { handler: Handler<C>; params: Record<string, string> } | { allowed: string[] } | null {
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
      return { handler: route.handler, params };
    }
    return allowed.length > 0 ? { allowed } : null;
  }
}
