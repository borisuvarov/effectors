// A small HTTP layer over node:http: routes, JSON bodies, errors as JSON, and
// static files for the site.

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline, type Readable } from 'node:stream';
import { clientKey } from './limits.js';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

export type Reply = { status?: number; headers?: Record<string, string> } & (
  | { json: unknown }
  | { bytes: Uint8Array }
  | { stream: Readable }
);

export type Request = {
  raw: IncomingMessage;
  /** Named parts of the path, such as `id` in `/api/tasks/:id`. */
  params: Record<string, string>;
  query: URLSearchParams;
  /**
   * Tells clients apart for rate limits: an IPv4 address or an IPv6 /64
   * (`clientKey`). It is used in memory only and never logged or stored.
   */
  client: string;
  /** The client's own address, as the socket or the trusted proxy reports it. Never logged or stored either. */
  address: string;
  /** The token from an `Authorization: Bearer` header, if there is one. */
  bearer: string | null;
};

export type Route = {
  method: string;
  pattern: RegExp;
  handle: (request: Request) => Promise<Reply> | Reply;
};

/** A route for a path template such as `/api/tasks/:id`. */
export const route = (method: string, template: string, handle: Route['handle']): Route => ({
  method,
  pattern: new RegExp(`^${template.replace(/:([a-zA-Z]+)/g, '(?<$1>[^/]+)')}$`),
  handle,
});

export async function readJson(raw: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of raw as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, `Request body is larger than ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Reported below.
  }
  throw new HttpError(400, 'Request body must be a JSON object');
}

const MEDIA_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/**
 * What a page of the site may load: its own files and its own server, and
 * nothing from anywhere else. The executor's key lives in the page, so a
 * script from elsewhere, or a frame around the page, is a way to it.
 */
export const SITE_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** Serves the built site from a folder. Unknown paths get `index.html`, so the site can route by itself. */
async function siteFile(siteDir: string, urlPath: string): Promise<Reply | null> {
  let relative: string;
  try {
    relative = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  const root = path.resolve(siteDir);
  let file = path.resolve(root, `.${path.posix.normalize(`/${relative}`)}`);
  if (file !== root && !file.startsWith(root + path.sep)) return null;

  let found = await stat(file).catch(() => null);
  if (!found?.isFile()) {
    // A missing asset is a 404; a missing page is the site's to handle.
    if (path.extname(file) !== '') return null;
    file = path.join(root, 'index.html');
    found = await stat(file).catch(() => null);
    if (!found?.isFile()) return null;
  }
  const page = path.extname(file) === '.html';
  return {
    stream: createReadStream(file),
    headers: {
      'content-type': MEDIA_TYPES[path.extname(file)] ?? 'application/octet-stream',
      'content-length': String(found.size),
      ...(page && { 'content-security-policy': SITE_POLICY, 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' }),
    },
  };
}

export type ServeOptions = {
  routes: Route[];
  siteDir: string | null;
  trustProxy: boolean;
  /** Called for failures the server did not expect. Must not log who asked. */
  onError: (where: string, error: unknown) => void;
};

function addressOf(raw: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    // A proxy appends the address it saw to whatever the client sent, so only
    // the last entry is the proxy's word. Anything before it is the client's.
    const forwarded = raw.headers['x-forwarded-for'];
    const last = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded)?.split(',').at(-1)?.trim();
    if (last) return last;
  }
  return raw.socket.remoteAddress ?? 'unknown';
}

/** The path and query of a request, or null for a request line that is not a path. */
function target(raw: IncomingMessage): URL | null {
  const path = raw.url ?? '/';
  // Only origin-form targets: "//host", "http://…" and the like are not paths on this server.
  if (!path.startsWith('/') || path.startsWith('//')) return null;
  try {
    return new URL(path, 'http://server');
  } catch {
    return null;
  }
}

/** The request handler for `http.createServer`. */
export function serve(options: ServeOptions): (raw: IncomingMessage, res: ServerResponse) => void {
  const find = async (raw: IncomingMessage, url: URL): Promise<Reply> => {
    const method = raw.method ?? 'GET';

    let pathKnown = false;
    for (const candidate of options.routes) {
      const match = candidate.pattern.exec(url.pathname);
      if (!match) continue;
      pathKnown = true;
      if (candidate.method !== method) continue;
      const authorization = raw.headers.authorization;
      const address = addressOf(raw, options.trustProxy);
      return candidate.handle({
        raw,
        params: { ...match.groups },
        query: url.searchParams,
        address,
        client: clientKey(address),
        bearer: authorization?.startsWith('Bearer ') ? authorization.slice(7) : null,
      });
    }
    if (pathKnown) throw new HttpError(405, `${method} is not allowed here`);

    if (options.siteDir !== null && (method === 'GET' || method === 'HEAD') && !url.pathname.startsWith('/api/')) {
      const file = await siteFile(options.siteDir, url.pathname);
      if (file) return file;
    }
    throw new HttpError(404, `Nothing at ${url.pathname}`);
  };

  const send = (res: ServerResponse, reply: Reply): void => {
    if (res.headersSent) return;
    const headers: Record<string, string> = { 'x-content-type-options': 'nosniff', ...reply.headers };
    const status = reply.status ?? 200;
    if ('json' in reply) {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
      res.end(JSON.stringify(reply.json));
    } else if ('bytes' in reply) {
      res.writeHead(status, { 'content-length': String(reply.bytes.length), ...headers });
      res.end(reply.bytes);
    } else {
      res.writeHead(status, headers);
      // Closes the file when the client goes away, and the connection when the file fails.
      pipeline(reply.stream, res, () => {});
    }
  };

  const fail = (raw: IncomingMessage, res: ServerResponse, error: unknown, where: string): void => {
    const expected = error instanceof HttpError;
    if (!expected) options.onError(where, error);
    // Whatever is left of the request body is of no use any more, and
    // nobody gets to make the server read it: answer, then hang up.
    res.once('finish', () => {
      if (!raw.complete) raw.destroy();
    });
    send(res, {
      status: expected ? error.status : 500,
      headers: { ...(expected ? error.headers : {}), ...(raw.complete ? {} : { connection: 'close' }) },
      json: { error: expected ? error.message : 'The server failed to handle the request' },
    });
  };

  return (raw, res) => {
    const url = target(raw);
    if (url === null) {
      fail(raw, res, new HttpError(400, 'The request target must be a path on this server'), 'request');
      return;
    }
    const where = `${raw.method} ${url.pathname}`;
    find(raw, url)
      .then((reply) => send(res, reply))
      .catch((error: unknown) => fail(raw, res, error, where))
      // Nothing a request does may take the process down.
      .catch((error: unknown) => {
        options.onError(where, error);
        res.destroy();
      });
  };
}
