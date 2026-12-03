import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { CodexModelProviderService } from '@/modules/providers/list/codex/codex-model-provider.service.js';
import { AppError } from '@/shared/index.js';
import type { CodexRpcClient } from '@/shared/index.js';

type Call = { method: string; params?: Record<string, any> };

/**
 * A scripted RPC client: the service talks only to app-server, so these tests
 * inject the protocol instead of reading config.toml or fetching an endpoint.
 */
function scriptedClient(handler: (method: string, params: Record<string, any>) => unknown) {
  const calls: Call[] = [];
  const request: CodexRpcClient['request'] = async (method, params) => {
    calls.push({ method, params: params as Call['params'] });
    return handler(method, params as Record<string, any>) as any;
  };
  const client: CodexRpcClient = {
    request,
    onNotification: () => () => {},
    onRequest: () => () => {},
    onExit: () => () => {},
  };
  return { client, calls };
}

/** Builds the rejection the transport surfaces for a native `error` frame. */
const rejected = (message: string, data?: unknown): AppError => new AppError(message, {
  code: 'CODEX_APP_SERVER_REJECTED', statusCode: 502, details: { rpcCode: -32600, rpcData: data },
});

const openaiSummary = { id: 'openai', name: 'OpenAI', canEdit: false, baseUrl: null, settings: { type: 'openai' } };
const gatewaySummary = {
  id: 'alpha', name: 'Alpha service', canEdit: true, baseUrl: 'https://alpha.example/v1',
  settings: { type: 'customGateway', auth: { mode: 'environmentVariable', envKey: 'ALPHA_TOKEN' } },
};

/** One `modelProvider/list` result; callers override individual fields. */
const nativeDirectory = (overrides: Record<string, unknown> = {}) => ({
  defaultProviderId: 'openai', canChangeDefault: true, data: [openaiSummary, gatewaySummary], ...overrides,
});

const nativeModel = (id: string, overrides: Record<string, unknown> = {}) => ({
  id, model: id, displayName: id.toUpperCase(), description: `${id} description`,
  supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high', description: 'Deep reasoning' }],
  defaultReasoningEffort: 'low', hidden: false, isDefault: false, ...overrides,
});

test('list() returns the credential-free native directory as the shared DTO', async () => {
  const bedrock = {
    id: 'amazon-bedrock', name: 'Amazon Bedrock', canEdit: true, baseUrl: null,
    settings: { type: 'bedrock', region: 'us-east-1', profile: null },
  };
  const gcp = {
    id: 'gcp', name: 'Google Cloud', canEdit: true, baseUrl: 'https://gcp.example/v1',
    settings: { type: 'gcp', location: null, projectId: 'project-a', credentialFile: '/keys/gcp.json' },
  };
  const { client, calls } = scriptedClient(() => nativeDirectory({
    defaultProviderId: 'alpha', data: [openaiSummary, gatewaySummary, bedrock, gcp],
  }));
  const service = new CodexModelProviderService(client);

  assert.deepEqual(await service.list(), {
    defaultProvider: 'alpha',
    hasCustomProviders: true,
    canChangeDefault: true,
    providers: [
      { id: 'openai', name: 'OpenAI', baseUrl: null, canEdit: false, settings: { type: 'openai' } },
      {
        id: 'alpha', name: 'Alpha service', baseUrl: 'https://alpha.example/v1', canEdit: true,
        settings: { type: 'customGateway', auth: { mode: 'environmentVariable', envKey: 'ALPHA_TOKEN' } },
      },
      {
        id: 'amazon-bedrock', name: 'Amazon Bedrock', baseUrl: null, canEdit: true,
        settings: { type: 'bedrock', region: 'us-east-1', profile: null },
      },
      {
        id: 'gcp', name: 'Google Cloud', baseUrl: 'https://gcp.example/v1', canEdit: true,
        settings: { type: 'gcp', location: null, projectId: 'project-a', credentialFile: '/keys/gcp.json' },
      },
    ],
  });
  assert.deepEqual(calls, [{ method: 'modelProvider/list', params: {} }]);
});

test('list() reports only the built-in service and refuses an unknown native service kind', async () => {
  const onlyBuiltIn = scriptedClient(() => nativeDirectory({ data: [openaiSummary] }));
  assert.deepEqual(await new CodexModelProviderService(onlyBuiltIn.client).list(), {
    defaultProvider: 'openai', hasCustomProviders: false, canChangeDefault: true,
    providers: [{ id: 'openai', name: 'OpenAI', baseUrl: null, canEdit: false, settings: { type: 'openai' } }],
  });

  const unknownKind = scriptedClient(() => nativeDirectory({ data: [{ ...gatewaySummary, settings: { type: 'mystery' } }] }));
  await assert.rejects(new CodexModelProviderService(unknownKind.client).list(), {
    code: 'CODEX_MODEL_PROVIDERS_INVALID', statusCode: 502,
  });

  const unreadable = scriptedClient(() => nativeDirectory({ data: undefined }));
  await assert.rejects(new CodexModelProviderService(unreadable.client).list(), {
    code: 'CODEX_MODEL_PROVIDERS_INVALID', statusCode: 502,
  });
});

test('models() aggregates every native page and keeps hidden rows out of the picker list', async () => {
  const pages: Record<string, unknown> = {
    '': { data: [nativeModel('shared'), nativeModel('reviewer', { hidden: true })], nextCursor: 'page-2' },
    'page-2': { data: [nativeModel('second', { isDefault: true })], nextCursor: null },
  };
  const { client, calls } = scriptedClient((method, params) => {
    assert.equal(method, 'model/list');
    return pages[String(params.cursor ?? '')];
  });

  assert.deepEqual(await new CodexModelProviderService(client).models('alpha'), {
    modelProvider: 'alpha',
    models: ['shared', 'second'],
    items: [
      {
        value: 'shared', label: 'SHARED', description: 'shared description',
        effort: { default: 'low', values: [{ value: 'low' }, { value: 'high', description: 'Deep reasoning' }] },
        isDefault: false, hidden: false,
      },
      {
        value: 'reviewer', label: 'REVIEWER', description: 'reviewer description',
        effort: { default: 'low', values: [{ value: 'low' }, { value: 'high', description: 'Deep reasoning' }] },
        isDefault: false, hidden: true,
      },
      {
        value: 'second', label: 'SECOND', description: 'second description',
        effort: { default: 'low', values: [{ value: 'low' }, { value: 'high', description: 'Deep reasoning' }] },
        isDefault: true, hidden: false,
      },
    ],
  });
  assert.deepEqual(calls, [
    { method: 'model/list', params: { modelProvider: 'alpha', includeHidden: true } },
    { method: 'model/list', params: { modelProvider: 'alpha', includeHidden: true, cursor: 'page-2' } },
  ]);
});

test('models(source gateway) reads the configured gateway catalog with its auth', async () => {
  const seen: Array<{
    url?: string;
    authorization?: string;
    header?: string;
    organization?: string;
    staticHeader?: string;
    emptyHeader?: string;
    duplicateHeader?: string;
    spaceHeader?: string;
  }> = [];
  const gateway = createServer((req, res) => {
    seen.push({
      url: req.url,
      header: req.headers['x-gateway'] as string | undefined,
      organization: req.headers['x-org'] as string | undefined,
      staticHeader: req.headers['x-static-only'] as string | undefined,
      emptyHeader: req.headers['x-empty'] as string | undefined,
      duplicateHeader: req.headers['x-dup'] as string | undefined,
      spaceHeader: req.headers['x-space'] as string | undefined,
      authorization: req.headers.authorization
    });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      data: [
        {
          id: 'openai/gpt-6.2-sol', display_name: 'GPT-6.2 Sol',
          magpie_label: 'GPT-6.2 Sol · OpenAI',
          reasoning_levels: ['low', 'high', 'max'],
        },
        {
          id: 'auto/deepseek-v4-pro', display_name: 'DeepSeek V4 Pro',
          magpie_label: 'DeepSeek V4 Pro · routing group', reasoning_levels: ['low', 'high'],
        },
        {
          id: 'opencode-go/deepseek-v4-pro', display_name: 'DeepSeek V4 Pro',
          magpie_label: 'DeepSeek V4 Pro · OpenCode Go', reasoning_levels: ['low', 'high'],
        },
        // An explicit empty list is the gateway's answer and stays unfilled.
        { id: 'opencode-go/glm-5.3', display_name: 'GLM 5.3', reasoning_levels: [] },
      ],
      has_more: false,
    }));
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const { port } = gateway.address() as AddressInfo;
  const { client, calls } = scriptedClient((method) => {
    assert.equal(method, 'config/read');
    return {
      config: {
        model_providers: {
          magpie: {
            base_url: `http://127.0.0.1:${port}/v1?region=eu&api-version=base`,
            wire_api: 'responses',
            experimental_bearer_token: 'test-token',
            http_headers: {
              'X-Gateway': 'yes', 'X-Static-Only': 'static', 'X-Dup': 'first', 'x-dup': 'second',
            },
            env_http_headers: {
              'X-Org': 'CLOUDCLI_TEST_GATEWAY_ORG',
              'x-gateway': 'CLOUDCLI_TEST_GATEWAY_OVERRIDE',
              'X-Empty': 'CLOUDCLI_TEST_GATEWAY_EMPTY',
              'X-Space': 'CLOUDCLI_TEST_GATEWAY_SPACE',
            },
            query_params: { 'api-version': 'fixture-v1', tenant: 'local' },
          },
        },
      },
    };
  });
  process.env.CLOUDCLI_TEST_GATEWAY_ORG = 'local-fixture';
  process.env.CLOUDCLI_TEST_GATEWAY_OVERRIDE = 'from-env';
  process.env.CLOUDCLI_TEST_GATEWAY_EMPTY = '';
  process.env.CLOUDCLI_TEST_GATEWAY_SPACE = '   ';
  try {
    assert.deepEqual(await new CodexModelProviderService(client).models('magpie', 'gateway'), {
      modelProvider: 'magpie',
      // The exact gateway ids stay namespaced; no native fallback model sneaks in.
      models: [
        'openai/gpt-6.2-sol',
        'auto/deepseek-v4-pro',
        'opencode-go/deepseek-v4-pro',
        'opencode-go/glm-5.3',
      ],
      // Only the safe picker DTO leaves the service: no gateway credentials or extra fields.
      items: [
        {
          value: 'openai/gpt-6.2-sol', label: 'GPT-6.2 Sol · OpenAI',
          effort: { values: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] },
          isDefault: false, hidden: false,
        },
        {
          value: 'auto/deepseek-v4-pro', label: 'DeepSeek V4 Pro · routing group',
          effort: { values: [{ value: 'low' }, { value: 'high' }] },
          isDefault: false, hidden: false,
        },
        {
          value: 'opencode-go/deepseek-v4-pro', label: 'DeepSeek V4 Pro · OpenCode Go',
          effort: { values: [{ value: 'low' }, { value: 'high' }] },
          isDefault: false, hidden: false,
        },
        { value: 'opencode-go/glm-5.3', label: 'GLM 5.3', isDefault: false, hidden: false },
      ],
    });
  } finally {
    delete process.env.CLOUDCLI_TEST_GATEWAY_ORG;
    delete process.env.CLOUDCLI_TEST_GATEWAY_OVERRIDE;
    delete process.env.CLOUDCLI_TEST_GATEWAY_EMPTY;
    delete process.env.CLOUDCLI_TEST_GATEWAY_SPACE;
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
  }
  assert.deepEqual(seen, [{
    url: '/v1/models?region=eu&api-version=fixture-v1&tenant=local',
    authorization: 'Bearer test-token',
    // The env mapping overrides the same static header case-insensitively.
    header: 'from-env',
    organization: 'local-fixture',
    staticHeader: 'static',
    // Empty and whitespace-only environment variables contribute no header.
    emptyHeader: undefined,
    spaceHeader: undefined,
    // Standard Headers.set keeps the last case-insensitive duplicate.
    duplicateHeader: 'second',
  }]);
  assert.deepEqual(calls, [{ method: 'config/read', params: {} }]);
});

test('models(source gateway) keeps one authorization header and lets the env mapping override the bearer fallback', async () => {
  const seen: Array<{ authorization?: string; caseHeader?: string }> = [];
  const gateway = createServer((req, res) => {
    seen.push({
      authorization: req.headers.authorization,
      caseHeader: req.headers['x-case'] as string | undefined,
    });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [] }));
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const { port } = gateway.address() as AddressInfo;
  const { client } = scriptedClient(() => ({
    config: {
      model_providers: {
        alpha: {
          base_url: `http://127.0.0.1:${port}/v1`,
          http_headers: { Authorization: 'Bearer static-fixture', 'X-Case': 'base-fixture' },
          env_http_headers: {
            authorization: 'CLOUDCLI_TEST_GATEWAY_AUTH',
            'x-case': 'CLOUDCLI_TEST_GATEWAY_CASE',
          },
          experimental_bearer_token: 'bearer-fallback-fixture',
        },
      },
    },
  }));
  process.env.CLOUDCLI_TEST_GATEWAY_AUTH = 'Bearer env-fixture';
  process.env.CLOUDCLI_TEST_GATEWAY_CASE = 'env-fixture';
  try {
    await new CodexModelProviderService(client).models('alpha', 'gateway');
  } finally {
    delete process.env.CLOUDCLI_TEST_GATEWAY_AUTH;
    delete process.env.CLOUDCLI_TEST_GATEWAY_CASE;
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
  }
  // The env mapping wins case-insensitively and suppresses the bearer fallback.
  assert.deepEqual(seen, [{ authorization: 'Bearer env-fixture', caseHeader: 'env-fixture' }]);
});

test('models(source gateway) keeps a successful empty catalog empty', async () => {
  const gateway = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [], has_more: false }));
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const { port } = gateway.address() as AddressInfo;
  const { client, calls } = scriptedClient((method) => {
    assert.equal(method, 'config/read');
    return {
      config: {
        model_providers: { alpha: { base_url: `http://127.0.0.1:${port}/v1` } },
      },
    };
  });
  try {
    assert.deepEqual(await new CodexModelProviderService(client).models('alpha', 'gateway'), {
      modelProvider: 'alpha', models: [], items: [],
    });
  } finally {
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
  }
  // A valid empty gateway catalog is authoritative; native model/list is not consulted.
  assert.deepEqual(calls, [{ method: 'config/read', params: {} }]);
});

test('models(source gateway) reports a gateway listing failure instead of the native catalog', async () => {
  const gateway = createServer((_req, res) => {
    res.statusCode = 503;
    res.end('unavailable');
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const { port } = gateway.address() as AddressInfo;
  const { client, calls } = scriptedClient((method) => {
    assert.equal(method, 'config/read');
    return {
      config: {
        model_providers: { alpha: { base_url: `http://127.0.0.1:${port}/v1` } },
      },
    };
  });
  try {
    await assert.rejects(new CodexModelProviderService(client).models('alpha', 'gateway'), {
      code: 'CODEX_MODEL_CATALOG_UNAVAILABLE',
      statusCode: 502,
      message: 'The configured gateway did not return its model catalog.',
    });
  } finally {
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
  }
  // A configured gateway never falls back to native model/list.
  assert.deepEqual(calls.map((call) => call.method), ['config/read']);
});

test('models(source gateway) falls back only when the catalog endpoint does not exist', async () => {
  let status = 404;
  const gateway = createServer((_req, res) => {
    res.statusCode = status;
    res.end('{}');
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const { port } = gateway.address() as AddressInfo;
  const { client, calls } = scriptedClient((method) => {
    if (method === 'config/read') {
      return { config: { model_providers: { alpha: { base_url: `http://127.0.0.1:${port}/v1` } } } };
    }
    assert.equal(method, 'model/list');
    return { data: [nativeModel('native-model')], nextCursor: null };
  });
  const service = new CodexModelProviderService(client);
  try {
    for (const missing of [404, 405]) {
      status = missing;
      calls.length = 0;
      assert.deepEqual((await service.models('alpha', 'gateway')).models, ['native-model']);
      assert.deepEqual(calls.map((call) => call.method), ['config/read', 'model/list']);
    }
    // Authentication, rate-limit and server failures remain explicit errors.
    for (const failing of [401, 403, 429, 503]) {
      status = failing;
      calls.length = 0;
      await assert.rejects(service.models('alpha', 'gateway'), {
        code: 'CODEX_MODEL_CATALOG_UNAVAILABLE', statusCode: 502,
      });
      assert.deepEqual(calls.map((call) => call.method), ['config/read']);
    }
  } finally {
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
  }
});

test('models(source gateway) keeps native auth modes on the native catalog unless an Authorization is configured', async () => {
  let gatewayRequests = 0;
  const gateway = createServer((_req, res) => {
    gatewayRequests += 1;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'gateway-model', reasoning_levels: [] }] }));
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const { port } = gateway.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  try {
    for (const provider of [
      { base_url: baseUrl, requires_openai_auth: true },
      { base_url: baseUrl, auth: { command: ['fixture-command'] } },
      { base_url: baseUrl, gateway_oauth: {} },
      { base_url: baseUrl, model_catalog_url: `${baseUrl}/custom-catalog` },
    ]) {
      const { client, calls } = scriptedClient((method) => {
        if (method === 'config/read') return { config: { model_providers: { probe: provider } } };
        assert.equal(method, 'model/list');
        return { data: [nativeModel('native-model')], nextCursor: null };
      });
      assert.deepEqual((await new CodexModelProviderService(client).models('probe', 'gateway')).models, [
        'native-model',
      ]);
      assert.deepEqual(calls.map((call) => call.method), ['config/read', 'model/list']);
    }
    assert.equal(gatewayRequests, 0);

    // A directly configured Authorization is enough to read the gateway listing.
    const { client, calls } = scriptedClient(() => ({
      config: {
        model_providers: {
          probe: {
            base_url: baseUrl,
            requires_openai_auth: true,
            http_headers: { Authorization: 'Bearer local-fixture' },
          },
        },
      },
    }));
    assert.deepEqual((await new CodexModelProviderService(client).models('probe', 'gateway')).models, [
      'gateway-model',
    ]);
    assert.deepEqual(calls.map((call) => call.method), ['config/read']);
    assert.equal(gatewayRequests, 1);
  } finally {
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
  }
});

test('models(source gateway) fills only omitted reasoning levels from one native read', async () => {
  const gateway = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      data: [
        { id: 'gateway-omitted' },
        { id: 'gateway-empty', reasoning_levels: [] },
        { id: 'gateway-explicit', reasoning_levels: ['medium'] },
      ],
    }));
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const { port } = gateway.address() as AddressInfo;
  const config = { config: { model_providers: { alpha: { base_url: `http://127.0.0.1:${port}/v1` } } } };
  const expectedItems = [
    {
      value: 'gateway-omitted', label: 'gateway-omitted',
      effort: { default: 'low', values: [{ value: 'low' }, { value: 'high', description: 'Deep reasoning' }] },
      isDefault: false, hidden: false,
    },
    { value: 'gateway-empty', label: 'gateway-empty', isDefault: false, hidden: false },
    {
      value: 'gateway-explicit', label: 'gateway-explicit',
      effort: { values: [{ value: 'medium' }] }, isDefault: false, hidden: false,
    },
  ];
  try {
    const { client, calls } = scriptedClient((method) => {
      if (method === 'config/read') return config;
      assert.equal(method, 'model/list');
      return {
        data: [
          nativeModel('gateway-omitted'),
          nativeModel('gateway-empty'),
          nativeModel('gateway-explicit'),
          nativeModel('native-only'),
        ],
        nextCursor: null,
      };
    });
    const catalog = await new CodexModelProviderService(client).models('alpha', 'gateway');
    assert.deepEqual(catalog.models, ['gateway-omitted', 'gateway-empty', 'gateway-explicit']);
    assert.deepEqual(catalog.items, expectedItems);
    assert.deepEqual(calls.map((call) => call.method), ['config/read', 'model/list']);

    // A failing native read leaves the real gateway result untouched.
    const failing = scriptedClient((method) => {
      if (method === 'config/read') return config;
      throw new Error('native catalog unavailable');
    });
    const fallback = await new CodexModelProviderService(failing.client).models('alpha', 'gateway');
    assert.deepEqual(fallback.models, ['gateway-omitted', 'gateway-empty', 'gateway-explicit']);
    assert.deepEqual(fallback.items.map((item) => item.effort), [undefined, undefined, { values: [{ value: 'medium' }] }]);
  } finally {
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
  }
});

test('models(source gateway) rejects unreadable, unreachable and broken-config gateway reads', async () => {
  const gateway = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: 'not-a-list' }));
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const { port } = gateway.address() as AddressInfo;
  const { client, calls } = scriptedClient((method) => {
    assert.equal(method, 'config/read');
    return {
      config: {
        model_providers: { alpha: { base_url: `http://127.0.0.1:${port}/v1` } },
      },
    };
  });
  try {
    await assert.rejects(new CodexModelProviderService(client).models('alpha', 'gateway'), {
      code: 'CODEX_MODEL_CATALOG_UNAVAILABLE', statusCode: 502,
    });
  } finally {
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
  }
  assert.deepEqual(calls.map((call) => call.method), ['config/read']);

  // The closed port stands in for a network failure or a timed-out listing.
  const offline = scriptedClient((method) => {
    assert.equal(method, 'config/read');
    return {
      config: {
        model_providers: { alpha: { base_url: `http://127.0.0.1:${port}/v1` } },
      },
    };
  });
  await assert.rejects(new CodexModelProviderService(offline.client).models('alpha', 'gateway'), {
    code: 'CODEX_MODEL_CATALOG_UNAVAILABLE', statusCode: 502,
  });
  assert.deepEqual(offline.calls.map((call) => call.method), ['config/read']);

  const unreadableConfig = scriptedClient(() => { throw new Error('config unreadable token=secret'); });
  await assert.rejects(
    new CodexModelProviderService(unreadableConfig.client).models('alpha', 'gateway'),
    {
      code: 'CODEX_MODEL_CATALOG_UNAVAILABLE',
      statusCode: 502,
      message: 'The configured gateway did not return its model catalog.',
    },
  );
  assert.deepEqual(unreadableConfig.calls.map((call) => call.method), ['config/read']);

  // A config read answering with an unreadable shape is a failure, not "no gateway".
  for (const value of [
    {},
    { config: 'unreadable' },
    { config: { model_providers: 'unreadable' } },
    { config: { model_providers: { alpha: 'unreadable' } } },
  ]) {
    const unreadable = scriptedClient(() => value);
    await assert.rejects(new CodexModelProviderService(unreadable.client).models('alpha', 'gateway'), {
      code: 'CODEX_MODEL_CATALOG_UNAVAILABLE', statusCode: 502,
    });
    assert.deepEqual(unreadable.calls.map((call) => call.method), ['config/read']);
  }

  // A configured address that is not a usable HTTP URL is a failure, not native.
  for (const base_url of ['not a url', 'ftp://gateway.example/v1']) {
    const unusable = scriptedClient(() => ({ config: { model_providers: { alpha: { base_url } } } }));
    await assert.rejects(new CodexModelProviderService(unusable.client).models('alpha', 'gateway'), {
      code: 'CODEX_MODEL_CATALOG_UNAVAILABLE', statusCode: 502,
    });
    assert.deepEqual(unusable.calls.map((call) => call.method), ['config/read']);
  }
});

test('models(source gateway) keeps the native branch for a service without a gateway address', async () => {
  for (const config of [
    { model_providers: { openai: { name: 'OpenAI' } } },
    { model_providers: { openai: { base_url: '' } } },
    {},
  ]) {
    const { client, calls } = scriptedClient((method) => {
      if (method === 'config/read') return { config };
      assert.equal(method, 'model/list');
      return { data: [nativeModel('shared'), nativeModel('reviewer', { hidden: true })], nextCursor: null };
    });
    const catalog = await new CodexModelProviderService(client).models('openai', 'gateway');
    // The built-in service keeps the native branch and its own hidden filtering.
    assert.deepEqual(catalog.models, ['shared']);
    assert.deepEqual(catalog.items.map((item) => item.value), ['shared', 'reviewer']);
    assert.deepEqual(calls.map((call) => call.method), ['config/read', 'model/list']);
  }
});

test('models() surfaces native provider and network failures without inventing a catalog', async () => {
  const notConfigured = scriptedClient(() => {
    throw rejected('This chat uses model provider “alpha”, which is no longer configured.', {
      type: 'modelProviderNotConfigured', modelProvider: 'alpha',
    });
  });
  await assert.rejects(new CodexModelProviderService(notConfigured.client).models('alpha'), {
    code: 'CODEX_MODEL_PROVIDER_NOT_FOUND', statusCode: 404,
  });

  const unknownRejection = scriptedClient(() => { throw rejected('Codex could not read this catalog.'); });
  await assert.rejects(new CodexModelProviderService(unknownRejection.client).models('alpha'), {
    code: 'CODEX_MODEL_CATALOG_FAILED', statusCode: 502, message: 'Codex could not read this catalog.',
  });

  const network = new Error('socket hang up');
  const offline = scriptedClient(() => { throw network; });
  await assert.rejects(new CodexModelProviderService(offline.client).models('alpha'), (error: unknown) => error === network);
});

test('setDefault() verifies the service, writes only model_provider and returns the effective directory', async () => {
  let directoryReads = 0;
  const { client, calls } = scriptedClient((method) => {
    if (method === 'modelProvider/list') {
      directoryReads += 1;
      return nativeDirectory({ defaultProviderId: directoryReads === 1 ? 'openai' : 'alpha' });
    }
    assert.equal(method, 'config/value/write');
    return { status: 'ok', version: 'sha256:1', filePath: '/home/u/.codex/config.toml', overriddenMetadata: null };
  });
  const service = new CodexModelProviderService(client);

  const saved = await service.setDefault('alpha');
  assert.equal(saved.defaultProvider, 'alpha');
  assert.deepEqual(calls, [
    { method: 'modelProvider/list', params: {} },
    { method: 'config/value/write', params: { keyPath: 'model_provider', value: 'alpha', mergeStrategy: 'replace' } },
    { method: 'modelProvider/list', params: {} },
  ]);
});

test('setDefault() rejects a missing service, a locked default and a skipped redundant write', async () => {
  const missing = scriptedClient(() => nativeDirectory());
  await assert.rejects(new CodexModelProviderService(missing.client).setDefault('missing'), {
    code: 'CODEX_MODEL_PROVIDER_NOT_FOUND', statusCode: 404,
  });
  assert.deepEqual(missing.calls.map((call) => call.method), ['modelProvider/list']);

  const locked = scriptedClient(() => nativeDirectory({ canChangeDefault: false }));
  await assert.rejects(new CodexModelProviderService(locked.client).setDefault('alpha'), {
    code: 'CODEX_MODEL_PROVIDER_DEFAULT_READONLY', statusCode: 409,
  });
  assert.deepEqual(locked.calls.map((call) => call.method), ['modelProvider/list']);

  const unchanged = scriptedClient(() => nativeDirectory({ defaultProviderId: 'alpha' }));
  assert.equal((await new CodexModelProviderService(unchanged.client).setDefault('alpha')).defaultProvider, 'alpha');
  assert.deepEqual(unchanged.calls.map((call) => call.method), ['modelProvider/list']);
});

test('setDefault() reports a write that a managed layer overrides as written but not in effect', async () => {
  const { client, calls } = scriptedClient((method) => {
    if (method === 'modelProvider/list') return nativeDirectory({ defaultProviderId: 'openai' });
    return {
      status: 'okOverridden',
      version: 'sha256:1',
      filePath: '/home/u/.codex/config.toml',
      overriddenMetadata: {
        effectiveValue: 'openai',
        message: 'Managed by the workspace administrator.',
        overridingLayer: { name: { type: 'mdm', domain: 'com.example', key: 'codex' }, version: 'sha256:2' },
      },
    };
  });
  await assert.rejects(new CodexModelProviderService(client).setDefault('alpha'), (error: any) => {
    assert.equal(error.code, 'CODEX_MODEL_PROVIDER_DEFAULT_OVERRIDDEN');
    assert.equal(error.statusCode, 409);
    assert.match(error.message, /wrote model_provider = "alpha" to config\.toml, but it is not in effect/);
    assert.match(error.message, /effective default is "openai"/);
    assert.match(error.message, /mdm configuration layer/);
    assert.match(error.message, /Managed by the workspace administrator\./);
    return true;
  });
  // The directory is re-read so the reported effective default is real.
  assert.deepEqual(calls.map((call) => call.method), ['modelProvider/list', 'config/value/write', 'modelProvider/list']);
});

test('create() forwards only an identity-less custom gateway and returns the native summary', async () => {
  const { client, calls } = scriptedClient((method) => {
    assert.equal(method, 'modelProvider/config/write');
    return { provider: { ...gatewaySummary, id: 'allocated-id' } };
  });
  const service = new CodexModelProviderService(client);

  assert.deepEqual(await service.create({ type: 'customGateway', name: 'Alpha service',
    baseUrl: 'https://alpha.example/v1', envKey: 'ALPHA_TOKEN' }), {
    id: 'allocated-id', name: 'Alpha service', baseUrl: 'https://alpha.example/v1', canEdit: true,
    settings: { type: 'customGateway', auth: { mode: 'environmentVariable', envKey: 'ALPHA_TOKEN' } },
  });
  assert.deepEqual(calls, [{
    method: 'modelProvider/config/write',
    params: { settings: {
      type: 'customGateway', providerId: null, name: 'Alpha service',
      baseUrl: 'https://alpha.example/v1', envKey: 'ALPHA_TOKEN',
    } },
  }]);

  const withId = scriptedClient(() => ({}));
  await assert.rejects(new CodexModelProviderService(withId.client).create({
    type: 'customGateway', providerId: 'chosen-id', name: 'Alpha',
  }), { code: 'CODEX_MODEL_PROVIDER_CREATE_UNSUPPORTED', statusCode: 400 });
  assert.deepEqual(withId.calls, []);
  await assert.rejects(new CodexModelProviderService(withId.client).create({
    type: 'bedrock', providerId: 'amazon-bedrock', region: 'us-east-1',
  }), { code: 'CODEX_MODEL_PROVIDER_CREATE_UNSUPPORTED', statusCode: 400 });
});

test('create() reports native field validation with the app-server explanation', async () => {
  const { client } = scriptedClient(() => {
    throw rejected('Enter an HTTP(S) base URL without credentials, a query, or a fragment.', {
      config_write_error_code: 'configValidationError',
    });
  });
  await assert.rejects(new CodexModelProviderService(client).create({
    type: 'customGateway', name: 'Alpha', baseUrl: 'not-a-url',
  }), {
    code: 'CODEX_MODEL_PROVIDER_INVALID',
    statusCode: 400,
    message: 'Enter an HTTP(S) base URL without credentials, a query, or a fragment.',
  });
});

test('update() authorizes by the path id and rechecks native editability before writing', async () => {
  const mismatch = scriptedClient(() => { throw new Error('must not be called'); });
  await assert.rejects(new CodexModelProviderService(mismatch.client).update('alpha', {
    type: 'customGateway', providerId: 'beta', name: 'Renamed',
  }), { code: 'CODEX_MODEL_PROVIDER_ID_MISMATCH', statusCode: 400 });
  assert.deepEqual(mismatch.calls, []);

  const missing = scriptedClient(() => nativeDirectory());
  await assert.rejects(new CodexModelProviderService(missing.client).update('missing', {
    type: 'customGateway', name: 'Renamed',
  }), { code: 'CODEX_MODEL_PROVIDER_NOT_FOUND', statusCode: 404 });
  assert.deepEqual(missing.calls.map((call) => call.method), ['modelProvider/list']);

  const readOnly = scriptedClient(() => nativeDirectory());
  await assert.rejects(new CodexModelProviderService(readOnly.client).update('openai', {
    type: 'customGateway', name: 'Renamed',
  }), { code: 'CODEX_MODEL_PROVIDER_READONLY', statusCode: 409 });
  assert.deepEqual(readOnly.calls.map((call) => call.method), ['modelProvider/list']);
});

test('update() writes with the path id as identity and maps config-write rejections', async () => {
  const { client, calls } = scriptedClient((method, params) => {
    if (method === 'modelProvider/list') return nativeDirectory();
    assert.deepEqual(params, { settings: { type: 'customGateway', providerId: 'alpha', name: 'Renamed' } });
    return { provider: { ...gatewaySummary, name: 'Renamed' } };
  });
  assert.equal((await new CodexModelProviderService(client).update('alpha', {
    type: 'customGateway', name: 'Renamed',
  })).name, 'Renamed');
  assert.deepEqual(calls.map((call) => call.method), ['modelProvider/list', 'modelProvider/config/write']);

  const layerReadOnly = scriptedClient((method) => {
    if (method === 'modelProvider/list') return nativeDirectory();
    throw rejected('The user layer is read-only.', { config_write_error_code: 'configLayerReadonly' });
  });
  await assert.rejects(new CodexModelProviderService(layerReadOnly.client).update('alpha', {
    type: 'customGateway', name: 'Renamed',
  }), { code: 'CODEX_MODEL_PROVIDER_READONLY', statusCode: 409 });

  const requirement = scriptedClient((method) => {
    if (method === 'modelProvider/list') return nativeDirectory();
    throw rejected('Requirements forbid this.', { config_write_error_code: 'RequirementReadonly' });
  });
  await assert.rejects(new CodexModelProviderService(requirement.client).update('alpha', {
    type: 'customGateway', name: 'Renamed',
  }), { code: 'CODEX_MODEL_PROVIDER_READONLY', statusCode: 409 });

  const conflict = scriptedClient((method) => {
    if (method === 'modelProvider/list') return nativeDirectory();
    throw rejected('The file changed.', { config_write_error_code: 'configVersionConflict' });
  });
  await assert.rejects(new CodexModelProviderService(conflict.client).update('alpha', {
    type: 'customGateway', name: 'Renamed',
  }), { code: 'CODEX_MODEL_PROVIDER_VERSION_CONFLICT', statusCode: 409 });

  const unknown = scriptedClient((method) => {
    if (method === 'modelProvider/list') return nativeDirectory();
    throw rejected('Codex refused this provider for another reason.', { config_write_error_code: 'somethingNew' });
  });
  await assert.rejects(new CodexModelProviderService(unknown.client).update('alpha', {
    type: 'customGateway', name: 'Renamed',
  }), {
    code: 'CODEX_MODEL_PROVIDER_WRITE_REJECTED',
    statusCode: 502,
    message: 'Codex refused this provider for another reason.',
  });
});
