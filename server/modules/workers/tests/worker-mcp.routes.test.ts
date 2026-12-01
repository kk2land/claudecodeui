import assert from 'node:assert/strict';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import test from 'node:test';

import express from 'express';

import { AppError } from '@/shared/index.js';
import type { WorkerHostService } from '@/shared/index.js';

import { createWorkerMcpRouter } from '../worker-mcp.routes.js';

function listen(app: express.Express): Promise<{ port: number; close(): Promise<void> }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function request(port: number, options: http.RequestOptions, body?: string | Buffer): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, ...options }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += String(chunk); });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: text }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('the Worker MCP proxy forwards owner auth, body and streaming response', async (t) => {
  const checked: Array<string | undefined> = [];
  const received: Array<{ url?: string; headers: http.IncomingHttpHeaders; body: string }> = [];
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += String(chunk); });
    req.on('end', () => {
      received.push({ url: req.url, headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'session-1' });
      res.write('event: message\n');
      res.end('data: {"ok":true}\n\n');
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const address = upstream.address();
  const upstreamPort = typeof address === 'object' && address ? address.port : 0;
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));

  // The real composition root mounts this router without a global body parser.
  const app = express();
  app.use('/api/worker-mcp', createWorkerMcpRouter({
    host: {
      isReady: () => true,
      prepareMcpRequest: async (authorization: string | undefined) => { checked.push(authorization); return null; },
    } as unknown as WorkerHostService,
    isEnabled: () => true,
    getPort: () => upstreamPort,
  }));
  const server = await listen(app);
  t.after(() => server.close());

  // Deliberately not canonical JSON: the proxy must forward the original bytes, not re-encode.
  const rawBody = '{\n  "jsonrpc": "2.0",\n  "id": 1,   "method": "tools/list"\n}';
  const response = await request(server.port, {
    method: 'POST',
    path: '/api/worker-mcp',
    headers: {
      authorization: 'Bearer owner-token',
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
  }, rawBody);
  assert.equal(response.status, 200);
  assert.match(response.body, /data: \{"ok":true\}/);
  assert.equal(received.length, 1);
  assert.deepEqual(checked, ['Bearer owner-token']);
  assert.equal(received[0].url, '/api/worker-mcp');
  assert.equal(received[0].headers.authorization, 'Bearer owner-token');
  assert.equal(received[0].headers['mcp-protocol-version'], '2025-06-18');
  assert.equal(received[0].body, rawBody);
});

test('the Worker MCP proxy forwards an unparsable body so the plugin owns the token decision', async (t) => {
  const received: string[] = [];
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += String(chunk); });
    req.on('end', () => {
      received.push(body);
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"unknown token"}');
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const address = upstream.address();
  const upstreamPort = typeof address === 'object' && address ? address.port : 0;
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));

  const app = express();
  app.use('/api/worker-mcp', createWorkerMcpRouter({
    host: {
      isReady: () => true,
      prepareMcpRequest: async () => null,
    } as unknown as WorkerHostService,
    isEnabled: () => true,
    getPort: () => upstreamPort,
  }));
  const server = await listen(app);
  t.after(() => server.close());

  // The host must not parse or reject this: an unknown token is answered by the plugin.
  const rawBody = '{"jsonrpc": "2.0", ';
  const response = await request(server.port, {
    method: 'POST',
    path: '/api/worker-mcp',
    headers: {
      authorization: 'Bearer unknown-token',
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(rawBody)),
    },
  }, rawBody);
  assert.equal(response.status, 401);
  assert.equal(JSON.parse(response.body).error, 'unknown token');
  assert.deepEqual(received, [rawBody]);
});

test('the Worker MCP proxy rejects disabled skills before forwarding stale tool calls', async (t) => {
  // The real composition root mounts this router without a global body parser.
  const app = express();
  app.use('/api/worker-mcp', createWorkerMcpRouter({
    host: {
      isReady: () => true,
      prepareMcpRequest: async () => {
        throw new AppError('The cloudcli-workers skill is disabled.', { code: 'WORKER_SKILL_DISABLED', statusCode: 403 });
      },
    } as unknown as WorkerHostService,
    isEnabled: () => true,
    getPort: () => 1,
  }));
  app.use((error: AppError, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.statusCode).json({ error: { code: error.code } });
  });
  const server = await listen(app);
  t.after(() => server.close());
  for (const name of ['worker_start', 'worker_resume']) {
    const response = await request(server.port, {
      method: 'POST', path: '/api/worker-mcp',
      headers: { authorization: 'Bearer owner-token', 'content-type': 'application/json' },
    }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }));
    assert.equal(response.status, 403);
    assert.equal(JSON.parse(response.body).error.code, 'WORKER_SKILL_DISABLED');
  }
});

test('the Worker MCP proxy forwards a compressed raw JSON body with its content-encoding', async (t) => {
  const received: Array<{ body: Buffer; encoding?: string; length?: string }> = [];
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => { chunks.push(chunk); });
    req.on('end', () => {
      received.push({
        body: Buffer.concat(chunks),
        encoding: typeof req.headers['content-encoding'] === 'string' ? req.headers['content-encoding'] : undefined,
        length: typeof req.headers['content-length'] === 'string' ? req.headers['content-length'] : undefined,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const address = upstream.address();
  const upstreamPort = typeof address === 'object' && address ? address.port : 0;
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));

  const app = express();
  app.use('/api/worker-mcp', createWorkerMcpRouter({
    host: {
      isReady: () => true,
      prepareMcpRequest: async () => null,
    } as unknown as WorkerHostService,
    isEnabled: () => true,
    getPort: () => upstreamPort,
  }));
  const server = await listen(app);
  t.after(() => server.close());

  const compressed = gzipSync(Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })));
  const response = await request(server.port, {
    method: 'POST',
    path: '/api/worker-mcp',
    headers: {
      authorization: 'Bearer owner-token',
      'content-type': 'application/json',
      'content-encoding': 'gzip',
      'content-length': String(compressed.length),
    },
  }, compressed);
  assert.equal(response.status, 200);
  assert.equal(received.length, 1);
  assert.deepEqual(received[0].body, compressed);
  assert.equal(received[0].encoding, 'gzip');
  assert.equal(received[0].length, String(compressed.length));
});

test('the Worker MCP proxy never starts or forwards to a disabled plugin', async () => {
  // The real composition root mounts this router without a global body parser.
  const app = express();
  app.use('/api/worker-mcp', createWorkerMcpRouter({
    host: { isReady: () => false } as WorkerHostService,
    isEnabled: () => false,
    getPort: () => 1,
  }));
  const server = await listen(app);
  try {
    const response = await request(server.port, { method: 'POST', path: '/api/worker-mcp' }, '{}');
    assert.equal(response.status, 503);
    assert.equal(JSON.parse(response.body).error.code, 'WORKER_MCP_UNAVAILABLE');
  } finally {
    await server.close();
  }
});

function proxyResponse(
  port: number,
  options: http.RequestOptions,
  body?: string,
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, ...options }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += String(chunk); });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: text, headers: response.headers }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function upstreamFor(handler: (req: http.IncomingMessage, body: string) => { status: number; headers?: http.OutgoingHttpHeaders; body: string }): Promise<{ port: number; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += String(chunk); });
    req.on('end', () => {
      const answer = handler(req, body);
      res.writeHead(answer.status, answer.headers);
      res.end(answer.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  return {
    port: typeof address === 'object' && address ? address.port : 0,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test('a successful explicit worker_yield hands off the captured turn before its receipt is released', async (t) => {
  const order: string[] = [];
  const forwarded: http.IncomingHttpHeaders[] = [];
  const upstream = await upstreamFor((req) => {
    forwarded.push(req.headers);
    order.push('answering');
    return {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-cloudcli-worker-yield-applied': 'handoff' },
      body: '{"jsonrpc":"2.0","id":1,"result":{"yielded":true}}',
    };
  });
  t.after(() => upstream.close());
  const app = express();
  app.use('/api/worker-mcp', createWorkerMcpRouter({
    host: {
      isReady: () => true,
      prepareMcpRequest: async () => ({
        handoff: { interrupt: async () => { order.push('interrupt'); return true; } },
      }),
    } as unknown as WorkerHostService,
    isEnabled: () => true,
    getPort: () => upstream.port,
  }));
  const server = await listen(app);
  t.after(() => server.close());

  const response = await proxyResponse(server.port, {
    method: 'POST', path: '/api/worker-mcp',
    headers: { authorization: 'Bearer owner-token', 'content-type': 'application/json' },
  }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'worker_yield', arguments: {} } }));
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).result.yielded, true);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0]['x-cloudcli-worker-yield'], 'handoff');
  // The internal marker never reaches the MCP client.
  assert.equal(response.headers['x-cloudcli-worker-yield-applied'], undefined);
  // The plugin answer is only released after the native interrupt was acknowledged.
  assert.deepEqual(order, ['answering', 'interrupt']);
});

test('a refused or failed handoff answers with a visible MCP error instead of the success receipt', async (t) => {
  const answers = [
    { outcome: 'refused', status: 409, code: 'WORKER_HANDOFF_REFUSED' },
    { outcome: 'unconfirmed', status: 504, code: 'WORKER_HANDOFF_UNCONFIRMED' },
    // Only the stable code is special: a native Codex transport error is an ordinary failure
    // for the route, which must not duplicate the adapter's protocol classification.
    { outcome: 'native-timeout', status: 502, code: 'WORKER_HANDOFF_FAILED' },
    { outcome: 'rejected', status: 502, code: 'WORKER_HANDOFF_FAILED' },
  ] as const;
  let current: (typeof answers)[number] = answers[0];
  const upstream = await upstreamFor(() => ({
    status: 200,
    headers: { 'content-type': 'application/json', 'x-cloudcli-worker-yield-applied': 'handoff' },
    body: '{"jsonrpc":"2.0","id":1,"result":{"yielded":true}}',
  }));
  t.after(() => upstream.close());
  const app = express();
  app.use('/api/worker-mcp', createWorkerMcpRouter({
    host: {
      isReady: () => true,
      prepareMcpRequest: async () => ({
        handoff: {
          interrupt: async () => {
            if (current.outcome === 'refused') return false;
            if (current.outcome === 'unconfirmed') {
              throw new AppError('The native turn interrupt was sent but its result is unconfirmed.', {
                code: 'WORKER_HANDOFF_UNCONFIRMED', statusCode: 504,
              });
            }
            if (current.outcome === 'native-timeout') {
              throw new AppError('Codex app-server did not confirm turn/interrupt.', {
                code: 'CODEX_APP_SERVER_TIMEOUT', statusCode: 504, details: { resultUnknown: true },
              });
            }
            throw new AppError('turn/interrupt was rejected.', { code: 'CODEX_APP_SERVER_REJECTED', statusCode: 502 });
          },
        },
      }),
    } as unknown as WorkerHostService,
    isEnabled: () => true,
    getPort: () => upstream.port,
  }));
  const server = await listen(app);
  t.after(() => server.close());

  for (const answer of answers) {
    current = answer;
    const response = await proxyResponse(server.port, {
      method: 'POST', path: '/api/worker-mcp',
      headers: { authorization: 'Bearer owner-token', 'content-type': 'application/json' },
    }, '{"jsonrpc":"2.0","id":1,"method":"tools/call"}');
    assert.equal(response.status, answer.status);
    assert.equal(JSON.parse(response.body).error.code, answer.code);
    assert.equal(response.body.includes('yielded'), false, 'only the native acknowledgement releases the success receipt');
  }
});

test('a failed or unmarked MCP answer never interrupts the captured turn', async (t) => {
  const interruptions: string[] = [];
  const answers = [
    { status: 200, headers: { 'content-type': 'application/json' }, body: '{"result":{}}' },
    { status: 500, headers: { 'content-type': 'application/json', 'x-cloudcli-worker-yield-applied': 'handoff' }, body: '{"error":"boom"}' },
  ];
  let index = 0;
  const upstream = await upstreamFor(() => answers[index++]);
  t.after(() => upstream.close());
  const app = express();
  app.use('/api/worker-mcp', createWorkerMcpRouter({
    host: {
      isReady: () => true,
      prepareMcpRequest: async () => ({
        handoff: { interrupt: async () => { interruptions.push('interrupt'); return true; } },
      }),
    } as unknown as WorkerHostService,
    isEnabled: () => true,
    getPort: () => upstream.port,
  }));
  const server = await listen(app);
  t.after(() => server.close());

  for (let attempt = 0; attempt < answers.length; attempt++) {
    const response = await proxyResponse(server.port, {
      method: 'POST', path: '/api/worker-mcp',
      headers: { authorization: 'Bearer owner-token', 'content-type': 'application/json' },
    }, '{"jsonrpc":"2.0","id":1,"method":"tools/call"}');
    assert.equal(response.status, answers[attempt].status);
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(interruptions, []);
});

test('a client-supplied handoff header is not forwarded to the plugin', async (t) => {
  let forwarded: http.IncomingHttpHeaders | undefined;
  const upstream = await upstreamFor((req) => {
    forwarded = req.headers;
    return { status: 200, headers: { 'content-type': 'application/json', 'x-cloudcli-worker-yield-applied': 'handoff' }, body: '{"result":{}}' };
  });
  t.after(() => upstream.close());
  const app = express();
  app.use('/api/worker-mcp', createWorkerMcpRouter({
    host: {
      isReady: () => true,
      prepareMcpRequest: async () => null,
    } as unknown as WorkerHostService,
    isEnabled: () => true,
    getPort: () => upstream.port,
  }));
  const server = await listen(app);
  t.after(() => server.close());

  const response = await proxyResponse(server.port, {
    method: 'POST', path: '/api/worker-mcp',
    headers: {
      authorization: 'Bearer owner-token',
      'content-type': 'application/json',
      'x-cloudcli-worker-yield': 'handoff',
    },
  }, '{"jsonrpc":"2.0","id":1,"method":"tools/call"}');
  assert.equal(response.status, 200);
  assert.equal(forwarded?.['x-cloudcli-worker-yield'], undefined);
  assert.equal(response.headers['x-cloudcli-worker-yield-applied'], undefined);
});

test('a known owner with a deferred turn forwards the deferred marker and never interrupts', async (t) => {
  let forwarded: http.IncomingHttpHeaders | undefined;
  const upstream = await upstreamFor((req) => {
    forwarded = req.headers;
    // Even a wrongly marked answer cannot end a turn the host did not capture for this request.
    return {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-cloudcli-worker-yield-applied': 'handoff' },
      body: '{"jsonrpc":"2.0","id":1,"result":{"deferred":true}}',
    };
  });
  t.after(() => upstream.close());
  const app = express();
  app.use('/api/worker-mcp', createWorkerMcpRouter({
    host: {
      isReady: () => true,
      // Known, authorized owner whose exact turn cannot be handed off right now (for example an
      // accepted user steer without its native user item yet).
      prepareMcpRequest: async () => ({ handoff: null }),
    } as unknown as WorkerHostService,
    isEnabled: () => true,
    getPort: () => upstream.port,
  }));
  const server = await listen(app);
  t.after(() => server.close());

  const response = await proxyResponse(server.port, {
    method: 'POST', path: '/api/worker-mcp',
    headers: { authorization: 'Bearer owner-token', 'content-type': 'application/json' },
  }, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"worker_yield"}}');
  // Deferred is distinct from the absence of a marker that an old host (or unknown token) sends.
  assert.equal(forwarded?.['x-cloudcli-worker-yield'], 'deferred');
  assert.equal(response.status, 200);
  assert.match(response.body, /"deferred":true/);
  assert.equal(response.headers['x-cloudcli-worker-yield-applied'], undefined);
});

test('a client abort before the marked answer is complete never interrupts the captured turn', async (t) => {
  const interruptions: string[] = [];
  const upstream = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json', 'x-cloudcli-worker-yield-applied': 'handoff' });
    // Start the answer but never finish it: the client aborts while it is buffered.
    res.write('{"partial":');
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const address = upstream.address();
  const upstreamPort = typeof address === 'object' && address ? address.port : 0;
  t.after(() => new Promise<void>((resolve) => {
    upstream.closeAllConnections();
    upstream.close(() => resolve());
  }));

  const app = express();
  app.use('/api/worker-mcp', createWorkerMcpRouter({
    host: {
      isReady: () => true,
      prepareMcpRequest: async () => ({
        handoff: { interrupt: async () => { interruptions.push('interrupt'); return true; } },
      }),
    } as unknown as WorkerHostService,
    isEnabled: () => true,
    getPort: () => upstreamPort,
  }));
  const server = await listen(app);
  t.after(() => server.close());

  await new Promise<void>((resolve) => {
    const req = http.request({
      hostname: '127.0.0.1', port: server.port, method: 'POST', path: '/api/worker-mcp',
      headers: { authorization: 'Bearer owner-token', 'content-type': 'application/json' },
    });
    req.on('error', () => resolve());
    req.end('{"jsonrpc":"2.0","id":1,"method":"tools/call"}');
    req.on('socket', () => setTimeout(() => { req.destroy(); resolve(); }, 20));
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(interruptions, []);
});

test('a truncated marked answer never interrupts and never forwards a partial success', async (t) => {
  const interruptions: string[] = [];
  const upstream = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json', 'x-cloudcli-worker-yield-applied': 'handoff' });
    res.write('{"jsonrpc":"2.0","id":1,"res');
    setTimeout(() => res.socket?.destroy(), 20);
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const address = upstream.address();
  const upstreamPort = typeof address === 'object' && address ? address.port : 0;
  t.after(() => new Promise<void>((resolve) => {
    upstream.closeAllConnections();
    upstream.close(() => resolve());
  }));
  const app = express();
  app.use('/api/worker-mcp', createWorkerMcpRouter({
    host: {
      isReady: () => true,
      prepareMcpRequest: async () => ({
        handoff: { interrupt: async () => { interruptions.push('interrupt'); return true; } },
      }),
    } as unknown as WorkerHostService,
    isEnabled: () => true,
    getPort: () => upstreamPort,
  }));
  const server = await listen(app);
  t.after(() => server.close());

  await assert.rejects(proxyResponse(server.port, {
    method: 'POST', path: '/api/worker-mcp',
    headers: { authorization: 'Bearer owner-token', 'content-type': 'application/json' },
  }, '{"jsonrpc":"2.0","id":1,"method":"tools/call"}'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(interruptions, []);
});
