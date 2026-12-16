import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { PlatformError } from '@bosun/contracts';
import { type HostDeps, handleInvocation } from './handler.ts';
import { errorName } from './logger.ts';
import { parseTraceparent } from './tracing.ts';

/**
 * The AgentCore Runtime service contract: `GET /ping` and `POST /invocations` on port 8080 (verified,
 * `docs/reference/aws-interfaces.md`).
 *
 * `node:http` rather than Express 5 (which the workspace declares): two fixed routes need no router or
 * middleware, and plain `node:http` gives exact control over the body limit, the status codes and the
 * abort on client disconnect, with nothing more in the bundle or the attack surface. Express can be dropped
 * from `package.json` with the next `npm install`.
 */

/** The step input is resolved JSON, not a document store; anything larger is refused. */
export const MAX_BODY_BYTES = 5 * 1024 * 1024;

const SESSION_HEADER = 'x-amzn-bedrock-agentcore-runtime-session-id';

export interface HostServer {
  readonly server: Server;
  /** Stops accepting requests, waits up to `graceMs` for running invocations, then aborts them. */
  shutdown(graceMs: number): Promise<void>;
}

export function createHostServer(deps: HostDeps): HostServer {
  const running = new Set<{ controller: AbortController; done: Promise<void> }>();

  const server = createServer((req, res) => {
    if (req.url === '/ping' && req.method === 'GET') {
      return sendJson(res, 200, { status: 'Healthy' });
    }
    if (req.url === '/invocations' && req.method === 'POST') {
      const controller = new AbortController();
      // A caller that goes away (the executor's call timed out) stops the model loop too.
      res.on('close', () => {
        if (!res.writableFinished) controller.abort(new Error('client closed'));
      });
      const done = serveInvocation(deps, req, res, controller.signal);
      const entry = { controller, done };
      running.add(entry);
      void done.finally(() => running.delete(entry));
      return;
    }
    sendJson(res, 404, new PlatformError('not_found', 'No such route.').toBody());
  });
  // Bodies are small; a client that trickles one is cut off rather than holding a session open.
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;

  return {
    server,
    async shutdown(graceMs) {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      const all = Promise.all([...running].map((entry) => entry.done));
      const grace = new Promise<void>((resolve) => setTimeout(resolve, graceMs).unref());
      await Promise.race([all, grace]);
      for (const entry of running) entry.controller.abort(new Error('shutdown'));
      await all;
      server.closeAllConnections();
      await closed;
    },
  };
}

async function serveInvocation(
  deps: HostDeps,
  req: IncomingMessage,
  res: ServerResponse,
  signal: AbortSignal,
): Promise<void> {
  try {
    const body = await readJson(req);
    if (body === undefined) {
      return sendJson(
        res,
        400,
        new PlatformError('validation', 'The body is not JSON or is too large.').toBody(),
      );
    }
    const traceparentHeader = req.headers.traceparent;
    const sessionHeader = req.headers[SESSION_HEADER];
    const response = await handleInvocation(
      deps,
      body,
      {
        traceparent: parseTraceparent(typeof traceparentHeader === 'string' ? traceparentHeader : undefined),
        sessionId: typeof sessionHeader === 'string' ? sessionHeader.slice(0, 128) : undefined,
      },
      signal,
    );
    sendJson(res, response.status, response.body);
  } catch (error) {
    deps.logger.error('invocation failed', { error: errorName(error) });
    if (!res.headersSent)
      sendJson(res, 500, new PlatformError('internal', 'The invocation failed.').toBody());
  }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      req.resume();
      return undefined;
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}
