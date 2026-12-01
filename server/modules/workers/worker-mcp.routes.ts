import http from 'node:http';

import express from 'express';

import {
  AppError,
  asyncHandler,
  WORKER_YIELD_DEFERRED,
  WORKER_YIELD_HEADER,
  WORKER_YIELD_MARKER,
  WORKER_YIELD_RESPONSE_HEADER,
} from '@/shared/index.js';
import type { WorkerHostService, WorkerYieldHandoff } from '@/shared/index.js';

/** Header allowlist that carries MCP authentication, protocol negotiation and resumption. */
const FORWARDED_HEADERS = [
  'authorization',
  'content-type',
  'accept',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
] as const;

/**
 * Stable host-side MCP endpoint. The bearer token is issued by `prepareSession`
 * and verified by the plugin itself; the host proxy never authenticates an
 * anonymous request by starting the plugin.
 */
export function createWorkerMcpRouter(dependencies: {
  host: WorkerHostService;
  isEnabled(): boolean;
  getPort(): number | null;
}): express.Router {
  const router = express.Router();

  router.all('*', asyncHandler(async (req, res, next) => {
    if (!dependencies.isEnabled() || !dependencies.host.isReady()) {
      res.status(503).json({ error: { code: 'WORKER_MCP_UNAVAILABLE', message: 'The Worker plugin is not ready.' } });
      return;
    }
    const port = dependencies.getPort();
    if (!port) {
      res.status(503).json({ error: { code: 'WORKER_MCP_UNAVAILABLE', message: 'The Worker plugin is not ready.' } });
      return;
    }
    // One trusted lookup per request: the handoff is captured synchronously before the skill
    // check awaits, so a turn started meanwhile is not mistaken for the one this request ends.
    // The markers are not in the allowlist above, so a client cannot ask the plugin to echo them.
    const prepared = await dependencies.host.prepareMcpRequest(req.headers.authorization);
    const handoff: WorkerYieldHandoff | null = req.method === 'POST' ? prepared?.handoff ?? null : null;
    // A known, authorized owner without a capturable turn is deferred, not unsupported: the
    // plugin answers YIELD_DEFERRED so the agent handles new user input before retrying. An
    // unknown token (null) and non-POST requests carry no marker at all.
    const yieldMarker = !prepared || req.method !== 'POST'
      ? null
      : handoff ? WORKER_YIELD_MARKER : WORKER_YIELD_DEFERRED;
    const headers: Record<string, string> = {};
    for (const name of FORWARDED_HEADERS) {
      const value = req.headers[name];
      if (typeof value === 'string') headers[name] = value;
    }
    // The server composition root mounts this router without a global body parser, so the
    // plugin's own 2 MB JSON parser must receive the original bytes. Forward the raw stream
    // (with the client's content-length when it sent one) instead of parsing here: the plugin
    // also owns the unknown-token response, which must not depend on host-side parsing.
    const body = req.body === undefined
      ? null
      : Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body));
    if (body) {
      headers['content-length'] = String(body.length);
    } else {
      // Raw bytes are still compressed when the client sent a compressed JSON body; keep the
      // encoding so the plugin's parser can decompress instead of rejecting the payload.
      if (typeof req.headers['content-length'] === 'string') {
        headers['content-length'] = req.headers['content-length'];
      }
      if (typeof req.headers['content-encoding'] === 'string') {
        headers['content-encoding'] = req.headers['content-encoding'];
      }
    }
    if (yieldMarker) headers[WORKER_YIELD_HEADER] = yieldMarker;
    const path = `/api/worker-mcp${req.url === '/' ? '' : req.url}`;
    const proxyRequest = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method: req.method,
      headers,
    }, (proxyResponse) => {
      const responseHeaders = { ...proxyResponse.headers };
      delete responseHeaders.connection;
      delete responseHeaders['transfer-encoding'];
      const applied = responseHeaders[WORKER_YIELD_RESPONSE_HEADER] === WORKER_YIELD_MARKER;
      // Internal marker: never expose it to the MCP client, even when it is not honored.
      delete responseHeaders[WORKER_YIELD_RESPONSE_HEADER];
      const status = proxyResponse.statusCode ?? 502;
      // Only a marked 2xx answer may end the captured turn. Every ordinary, unmarked, failed or
      // redirected answer keeps the existing streaming passthrough without host-side parsing.
      const confirmed = handoff && applied && status >= 200 && status < 300 ? handoff : null;
      if (!confirmed) {
        res.writeHead(status, responseHeaders);
        proxyResponse.pipe(res);
        proxyResponse.on('error', () => res.destroy());
        return;
      }
      // This one short internal receipt is buffered so the handoff decision precedes the
      // downstream success. A truncated or aborted plugin answer proves no handoff was
      // delivered, so it neither interrupts nor forwards a partial success.
      const chunks: Buffer[] = [];
      let upstreamFailed = false;
      proxyResponse.on('data', (chunk: Buffer | string) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      proxyResponse.once('aborted', () => { upstreamFailed = true; });
      proxyResponse.once('error', () => { upstreamFailed = true; });
      // An aborted or reset upstream never emits `end`: close it out so the downstream does
      // not hang waiting for a receipt that will never be complete.
      proxyResponse.once('close', () => {
        if (!proxyResponse.complete) {
          upstreamFailed = true;
          res.destroy();
        }
      });
      proxyResponse.once('end', () => {
        if (upstreamFailed || !proxyResponse.complete) {
          res.destroy();
          return;
        }
        // The client already left before any interrupt was sent: nothing to hand off.
        if (res.destroyed || res.writableEnded || !res.writable) return;
        void (async () => {
          try {
            // The prompt is already reserved for this turn: a client that leaves while the
            // native turn ends is the intended handoff, so a disconnect is not an error.
            const interrupted = await confirmed.interrupt();
            if (res.destroyed || res.writableEnded) return;
            if (!interrupted) {
              res.status(409).json({
                error: {
                  code: 'WORKER_HANDOFF_REFUSED',
                  message: 'The turn handoff was refused because this turn already ended, the user took over, or another handoff is in flight. Handle the new user input in this same turn; if only waiting remains, end briefly.',
                },
              });
              return;
            }
            // Success means only that the native RPC acknowledged the interrupt. The plugin's
            // own answer is released now; the runtime reports idle on the real native terminal.
            res.writeHead(status, responseHeaders);
            res.end(Buffer.concat(chunks));
          } catch (error) {
            if (res.destroyed || res.writableEnded) {
              // The caller is already gone because the native turn ended for the handoff.
              console.error('[Workers] worker_yield handoff failed after the client left:', error instanceof Error ? error.message : String(error));
              return;
            }
            // Only the provider's stable unconfirmed code maps to 504; transport-native
            // classifications stay inside the adapter that owns that protocol.
            if (error instanceof AppError && error.code === 'WORKER_HANDOFF_UNCONFIRMED') {
              res.status(504).json({
                error: {
                  code: 'WORKER_HANDOFF_UNCONFIRMED',
                  message: 'The native turn interrupt was sent but its result is unconfirmed. Do not start another handoff for this turn; handle the new user input in this same turn, or end briefly if only waiting remains.',
                },
              });
              return;
            }
            res.status(502).json({
              error: {
                code: 'WORKER_HANDOFF_FAILED',
                message: `The native turn could not be handed off: ${error instanceof Error ? error.message : String(error)}. Handle the new user input in this same turn; if only waiting remains, end briefly.`,
              },
            });
          }
        })();
      });
    });
    proxyRequest.on('error', next);
    req.on('aborted', () => proxyRequest.destroy());
    if (body) {
      proxyRequest.write(body);
      proxyRequest.end();
    } else {
      // A GET/HEAD request ends immediately; a POST streams through unmodified.
      req.pipe(proxyRequest);
    }
  }));

  return router;
}
