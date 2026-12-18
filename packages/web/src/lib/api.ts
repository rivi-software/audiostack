import type { ApiError } from '@audiostack/shared';

/** A failed API call. `fields` carries per-field messages keyed by dotted path ("streams.0.mount"). */
export class ApiFailure extends Error {
  readonly status: number;
  readonly fields: Record<string, string>;
  constructor(status: number, message: string, fields: Record<string, string> = {}) {
    super(message);
    this.name = 'ApiFailure';
    this.status = status;
    this.fields = fields;
  }
}

const unauthorizedListeners = new Set<() => void>();

/** Called whenever any request comes back 401, so the app can show the login page. */
export function onUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => unauthorizedListeners.delete(listener);
}

async function failureFrom(res: Response): Promise<ApiFailure> {
  let message = res.statusText || `Request failed (${res.status})`;
  let fields: Record<string, string> = {};
  try {
    const body = (await res.json()) as Partial<ApiError>;
    if (typeof body.error === 'string' && body.error) message = body.error;
    if (body.fields && typeof body.fields === 'object') fields = body.fields;
  } catch {
    // Not JSON: keep the status text.
  }
  if (res.status === 502 || res.status === 503 || res.status === 504) message = 'The controller is not reachable right now.';
  return new ApiFailure(res.status, message, fields);
}

interface RequestOptions {
  signal?: AbortSignal;
  /** Do not treat a 401 as "session expired" (used by the login form itself). */
  quiet401?: boolean;
}

async function request<T>(method: string, path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      credentials: 'same-origin',
      headers: body !== undefined && !isForm ? { 'Content-Type': 'application/json' } : undefined,
      body: body === undefined ? undefined : isForm ? (body as FormData) : JSON.stringify(body),
      signal: options.signal,
    });
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause;
    throw new ApiFailure(0, 'The server did not answer. Check the connection.');
  }
  if (res.status === 401 && !options.quiet401) unauthorizedListeners.forEach((listener) => listener());
  if (!res.ok) throw await failureFrom(res);
  if (res.status === 204) return undefined as T;
  const type = res.headers.get('content-type') ?? '';
  return (type.includes('json') ? await res.json() : await res.text()) as T;
}

export const api = {
  get: <T>(path: string, options?: RequestOptions) => request<T>('GET', path, undefined, options),
  post: <T>(path: string, body?: unknown, options?: RequestOptions) => request<T>('POST', path, body ?? {}, options),
  put: <T>(path: string, body: unknown, options?: RequestOptions) => request<T>('PUT', path, body, options),
  del: <T>(path: string, options?: RequestOptions) => request<T>('DELETE', path, undefined, options),

  /** Multipart upload with progress (0 to 1). */
  upload<T>(path: string, file: File, onProgress?: (fraction: number) => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const form = new FormData();
      form.append('file', file);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api${path}`);
      xhr.withCredentials = true;
      xhr.responseType = 'text';
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) onProgress?.(event.loaded / event.total);
      };
      xhr.onerror = () => reject(new ApiFailure(0, 'The upload was interrupted. Check the connection.'));
      xhr.onload = () => {
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(xhr.responseText);
        } catch {
          parsed = null;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(parsed as T);
          return;
        }
        if (xhr.status === 401) unauthorizedListeners.forEach((listener) => listener());
        const err = (parsed ?? {}) as Partial<ApiError>;
        const fallback = xhr.status === 413 ? 'This file is too large.' : `Upload failed (${xhr.status})`;
        reject(new ApiFailure(xhr.status, err.error || fallback, err.fields ?? {}));
      };
      xhr.send(form);
    });
  },
};

export function errorMessage(error: unknown): string {
  if (error instanceof ApiFailure) return error.message;
  if (error instanceof Error) return error.message;
  return 'Something went wrong.';
}
