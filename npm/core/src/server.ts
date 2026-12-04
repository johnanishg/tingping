import type { IncomingHttpHeaders, IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { TingPingEngine } from './engine.js';
import { WsTransport } from './drivers/socket.js';
import { TingPingError } from './errors.js';
import { CloseCode, PROTOCOL, type ClientIdentity, type ErrorCode } from './types.js';
import { parseJsonBody } from './validation.js';

/** What the host's `authenticate` hook receives. */
export interface AuthRequest {
  method: string;
  /** Path relative to the tingping base path, e.g. `/devices/register` or `/ws`. */
  path: string;
  headers: IncomingHttpHeaders;
  query: URLSearchParams;
  /** The raw Node request, for frameworks that attach state to it. */
  request: IncomingMessage;
}

/**
 * Bridges tingping to your existing auth (PROTOCOL.md §3.2). Return the caller's
 * identity, or null/undefined to reject with 401 / close 4401.
 */
export type Authenticate = (
  request: AuthRequest,
) => ClientIdentity | null | undefined | Promise<ClientIdentity | null | undefined>;

export interface CorsOptions {
  /** Allowed origins: `'*'`, a list, or a predicate. */
  origin: '*' | string[] | ((origin: string) => boolean);
  /** Send `Access-Control-Allow-Credentials: true`. */
  credentials?: boolean;
  maxAgeSeconds?: number;
}

export interface TingPingHttpOptions {
  /** Mount point of every endpoint. Default `/tingping`. Use `''` when a framework strips the mount path. */
  basePath?: string;
  /** Client authentication hook. Omit only for local development. */
  authenticate?: Authenticate;
  /** Answer CORS preflights for browser clients on other origins. */
  cors?: CorsOptions;
}

export type RequestListener = (req: IncomingMessage, res: ServerResponse) => void;

export interface TingPingRequestHandler {
  /** True when the request targets the tingping base path. */
  matches(req: IncomingMessage): boolean;
  /** Handles a matching request. Resolves to false when the path is not tingping's. */
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
}

interface RequestWithBody extends IncomingMessage {
  rawBody?: unknown;
  body?: unknown;
  _body?: unknown;
}

function normalizeBasePath(basePath: string | undefined): string {
  const value = basePath ?? '/tingping';
  if (value === '' || value === '/') return '';
  const withSlash = value.startsWith('/') ? value : `/${value}`;
  return withSlash.endsWith('/') ? withSlash.slice(0, -1) : withSlash;
}

function parseUrl(req: IncomingMessage): URL {
  return new URL(req.url ?? '/', 'http://tingping.local');
}

function relativePath(pathname: string, basePath: string): string | null {
  if (basePath === '') return pathname;
  if (pathname === basePath) return '/';
  if (pathname.startsWith(`${basePath}/`)) return pathname.slice(basePath.length);
  return null;
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload).toString(),
    ...headers,
  });
  res.end(payload);
}

function sendError(res: ServerResponse, status: number, code: ErrorCode, message: string, headers?: Record<string, string>): void {
  sendJson(res, status, { error: { code, message } }, headers);
}

class BodyTooLargeError extends Error {}

/** Reads the request body as raw bytes, honouring bodies already captured by a framework. */
async function readRawBody(req: RequestWithBody, limit: number): Promise<Uint8Array | null> {
  if (req.rawBody instanceof Uint8Array) return req.rawBody;
  if (typeof req.rawBody === 'string') return Buffer.from(req.rawBody, 'utf8');
  if (req.body instanceof Uint8Array) return req.body;
  if (req._body === true || req.readableEnded) return null;
  return new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) tooLarge = true;
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) reject(new BodyTooLargeError());
      else resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

function isOriginAllowed(cors: CorsOptions, origin: string): boolean {
  if (cors.origin === '*') return true;
  if (Array.isArray(cors.origin)) return cors.origin.includes(origin);
  return cors.origin(origin);
}

function corsHeaders(cors: CorsOptions | undefined, req: IncomingMessage): Record<string, string> {
  const origin = req.headers.origin;
  if (cors === undefined || origin === undefined || !isOriginAllowed(cors, origin)) return {};
  const headers: Record<string, string> = {
    'access-control-allow-origin': cors.origin === '*' && cors.credentials !== true ? '*' : origin,
    vary: 'Origin',
  };
  if (cors.credentials === true) headers['access-control-allow-credentials'] = 'true';
  return headers;
}

const ROUTES: Record<string, string> = {
  '/health': 'GET',
  '/vapid-public-key': 'GET',
  '/devices/register': 'POST',
  '/devices/unregister': 'POST',
  '/dispatch': 'POST',
  '/ws': 'GET',
};

const warnedEngines = new WeakSet<TingPingEngine>();

/**
 * Creates a framework-neutral handler for every tingping HTTP endpoint
 * (PROTOCOL.md §2).
 */
export function createRequestHandler(engine: TingPingEngine, options: TingPingHttpOptions = {}): TingPingRequestHandler {
  const basePath = normalizeBasePath(options.basePath);
  const { authenticate, cors } = options;

  async function identify(req: IncomingMessage, url: URL, path: string): Promise<ClientIdentity | null | false> {
    if (authenticate === undefined) {
      if (!warnedEngines.has(engine)) {
        warnedEngines.add(engine);
        engine.logger.warn(
          'no authenticate hook configured: client endpoints are UNAUTHENTICATED. Do not use this in production.',
        );
      }
      return null;
    }
    const identity = await authenticate({
      method: req.method ?? 'GET',
      path,
      headers: req.headers,
      query: url.searchParams,
      request: req,
    });
    return identity === null || identity === undefined ? false : identity;
  }

  async function readJson(req: RequestWithBody): Promise<unknown> {
    const raw = await readRawBody(req, PROTOCOL.MAX_BODY_BYTES);
    if (raw !== null) return parseJsonBody(raw);
    if (req.body !== undefined) return req.body;
    throw new TingPingError(400, 'INVALID_JSON', 'request body is missing');
  }

  async function route(req: RequestWithBody, res: ServerResponse, url: URL, path: string): Promise<void> {
    const extra = corsHeaders(cors, req);
    const method = req.method ?? 'GET';

    if (method === 'OPTIONS' && cors !== undefined) {
      res.writeHead(204, {
        ...extra,
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'Authorization, Content-Type, X-API-Key, X-Timestamp, X-Signature',
        'access-control-max-age': String(cors.maxAgeSeconds ?? 600),
      });
      res.end();
      return;
    }

    const allowed = ROUTES[path];
    if (allowed === undefined) {
      sendError(res, 404, 'NOT_FOUND', `no tingping endpoint at ${path}`, extra);
      return;
    }
    if (method !== allowed) {
      sendError(res, 405, 'METHOD_NOT_ALLOWED', `${path} only accepts ${allowed}`, { ...extra, allow: allowed });
      return;
    }

    switch (path) {
      case '/health':
        sendJson(res, 200, { status: 'ok' }, extra);
        return;
      case '/vapid-public-key': {
        const key = engine.getVapidPublicKey();
        if (key === null) sendError(res, 404, 'NOT_CONFIGURED', 'Web Push (VAPID) is not configured', extra);
        else sendJson(res, 200, { public_key: key }, extra);
        return;
      }
      case '/ws':
        sendError(res, 426, 'UPGRADE_REQUIRED', 'use a WebSocket upgrade for /ws', { ...extra, upgrade: 'websocket' });
        return;
      case '/dispatch': {
        const raw = await readRawBody(req, PROTOCOL.MAX_BODY_BYTES);
        if (raw === null) {
          throw new TingPingError(
            500,
            'INTERNAL_ERROR',
            'the request body was consumed before tingping could verify its signature; ' +
              'mount tingping before body parsers or capture req.rawBody (see captureRawBody)',
          );
        }
        const result = await engine.handleDispatchRequest(req.headers, raw);
        sendJson(res, 202, result, extra);
        return;
      }
      case '/devices/register':
      case '/devices/unregister': {
        const identity = await identify(req, url, path);
        if (identity === false) {
          sendError(res, 401, 'UNAUTHENTICATED', 'authentication required', extra);
          return;
        }
        const body = await readJson(req);
        if (path === '/devices/register') {
          const record = await engine.registerDevice(body, identity);
          sendJson(res, 200, { status: 'ok', token: record.token }, extra);
        } else {
          await engine.unregisterDevice(body, identity);
          sendJson(res, 200, { status: 'ok' }, extra);
        }
        return;
      }
      default:
        sendError(res, 404, 'NOT_FOUND', `no tingping endpoint at ${path}`, extra);
    }
  }

  return {
    matches(req) {
      return relativePath(parseUrl(req).pathname, basePath) !== null;
    },
    async handle(req, res) {
      const url = parseUrl(req);
      const path = relativePath(url.pathname, basePath);
      if (path === null) return false;
      try {
        await route(req, res, url, path);
      } catch (error) {
        const extra = corsHeaders(cors, req);
        if (error instanceof BodyTooLargeError) {
          sendError(res, 413, 'PAYLOAD_TOO_LARGE', `body exceeds ${PROTOCOL.MAX_BODY_BYTES} bytes`, {
            ...extra,
            connection: 'close',
          });
        } else if (error instanceof TingPingError) {
          sendError(res, error.status, error.code, error.message, extra);
        } else {
          engine.logger.error('unhandled error in tingping handler', {
            error: error instanceof Error ? error.message : String(error),
          });
          sendError(res, 500, 'INTERNAL_ERROR', 'internal server error', extra);
        }
      }
      return true;
    },
  };
}

export interface TingPingWebSocketHandler {
  /** True when an upgrade request targets `<basePath>/ws`. */
  matches(req: IncomingMessage): boolean;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  close(): Promise<void>;
}

/** Creates the WebSocket upgrade handler for `<basePath>/ws` (PROTOCOL.md §6). */
export function createWebSocketHandler(
  engine: TingPingEngine,
  options: TingPingHttpOptions = {},
): TingPingWebSocketHandler {
  const basePath = normalizeBasePath(options.basePath);
  const wss = new WebSocketServer({ noServer: true, maxPayload: PROTOCOL.MAX_BODY_BYTES });
  const { authenticate } = options;

  return {
    matches(req) {
      return relativePath(parseUrl(req).pathname, basePath) === '/ws';
    },
    handleUpgrade(req, socket, head) {
      const url = parseUrl(req);
      wss.handleUpgrade(req, socket, head, (ws) => {
        const transport = new WsTransport(ws);
        void (async () => {
          let identity: ClientIdentity | null = null;
          if (authenticate !== undefined) {
            let result: ClientIdentity | null | undefined;
            try {
              result = await authenticate({
                method: req.method ?? 'GET',
                path: '/ws',
                headers: req.headers,
                query: url.searchParams,
                request: req,
              });
            } catch (error) {
              engine.logger.error('authenticate hook threw during WebSocket handshake', {
                error: error instanceof Error ? error.message : String(error),
              });
              result = null;
            }
            if (result === null || result === undefined) {
              transport.close(CloseCode.UNAUTHENTICATED, 'UNAUTHENTICATED');
              return;
            }
            identity = result;
          }
          await engine.acceptConnection(
            transport,
            { userId: url.searchParams.get('user_id'), deviceId: url.searchParams.get('device_id') },
            identity,
          );
        })();
      });
    },
    close() {
      return new Promise<void>((resolve) => {
        for (const client of wss.clients) client.terminate();
        wss.close(() => resolve());
      });
    },
  };
}

export interface AttachOptions extends TingPingHttpOptions {
  httpServer: HttpServer | HttpsServer;
  engine: TingPingEngine;
  /**
   * Accepted for convenience and not required: tingping hooks the HTTP server
   * itself, ahead of any framework, so it always sees raw request bodies.
   */
  app?: unknown;
}

export interface TingPingAttachment {
  handler: TingPingRequestHandler;
  websocket: TingPingWebSocketHandler;
  /** Detaches from the server and closes the WebSocket server (not the engine). */
  close(): Promise<void>;
}

/**
 * Serves tingping on an existing Node HTTP(S) server. Requests under `basePath`
 * are handled by tingping *before* your framework (Express, Koa, …) sees them;
 * everything else is passed through untouched. Call it after `createServer(app)`.
 */
export function attachTingPing(options: AttachOptions): TingPingAttachment {
  const { httpServer, engine } = options;
  const handler = createRequestHandler(engine, options);
  const websocket = createWebSocketHandler(engine, options);

  const previous = httpServer.listeners('request') as RequestListener[];
  httpServer.removeAllListeners('request');
  const onRequest: RequestListener = (req, res) => {
    if (handler.matches(req)) {
      void handler.handle(req, res);
      return;
    }
    if (previous.length === 0) {
      sendError(res, 404, 'NOT_FOUND', 'not found');
      return;
    }
    for (const listener of previous) listener.call(httpServer, req, res);
  };
  httpServer.on('request', onRequest);

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (websocket.matches(req)) {
      websocket.handleUpgrade(req, socket, head);
    } else if (httpServer.listenerCount('upgrade') === 1) {
      socket.destroy();
    }
  };
  httpServer.on('upgrade', onUpgrade);

  return {
    handler,
    websocket,
    async close() {
      httpServer.off('request', onRequest);
      for (const listener of previous) httpServer.on('request', listener);
      httpServer.off('upgrade', onUpgrade);
      await websocket.close();
    },
  };
}

/** Connect/Express-style middleware signature. */
export type Middleware = (req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void) => void;

/**
 * Express/Connect middleware alternative to `attachTingPing`, for hosts that want
 * their own middleware (auth, logging) to run first, e.g.
 * `app.use('/tingping', requireUser, createTingPingMiddleware(engine, { basePath: '' }))`.
 *
 * `POST /dispatch` needs the raw body: mount this before body parsers, or use
 * `express.json({ verify: captureRawBody })`. WebSockets still need
 * `createWebSocketHandler` wired to the server's `upgrade` event.
 */
export function createTingPingMiddleware(engine: TingPingEngine, options: TingPingHttpOptions = {}): Middleware {
  const handler = createRequestHandler(engine, options);
  return (req, res, next) => {
    if (!handler.matches(req)) {
      next();
      return;
    }
    handler.handle(req, res).then(
      (handled) => {
        if (!handled) next();
      },
      (error: unknown) => next(error),
    );
  };
}

/** `verify` callback for `express.json()` that keeps the exact bytes for HMAC verification. */
export function captureRawBody(req: IncomingMessage, _res: ServerResponse, buffer: Buffer): void {
  (req as RequestWithBody).rawBody = Buffer.from(buffer);
}
