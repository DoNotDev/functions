// packages/functions/src/shared/ai/capabilities/__tests__/describe.test.ts
// The description: MCP tool fields in the request language, fact-filled fields hidden, enums as
// titled oneOf, capabilities not offered on the place described (`offeredOn`: api or mcp)
// and capabilities whose when is false (or disabled) absent, a capability over tables present
// while one of its tables is on (its when, its switch "<verb>.<table>"),
// those kept out of the chat present with their lists and nested objects, texts at every depth;
// the OpenAPI mapping (path /ai/<name>, operationId, summary, Idempotency-Key on writes,
// arguments = inputSchema, structuredContent = outputSchema).

import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import type { CapabilityCaller } from '@donotdev/core/server';

import { defineAI, defineBrowserCapability, defineCapability } from '../define';
import { describeTools, toOpenApi } from '../describe';
import { PageInputFields, PageOutputFields } from '../paging';
import { createTexts } from '../translate';

const problem = defineCapability({
  name: 'problem',
  description: 'Reporting a problem with something they bought from us',
  inputSchema: v.object({
    kind: v.picklist(['damaged', 'missing']),
    text: v.string(),
    tier: v.number(),
  }),
  outputSchema: v.object({ received: v.literal(true) }),
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  when: { fact: 'can:orders:view', op: 'truthy' },
  fill: { tier: { fact: 'tier' } },
  handler: async () => ({ resultType: 'complete', structuredContent: { received: true } }),
});

const faq = defineCapability({
  name: 'faq',
  inputSchema: v.object({}),
  outputSchema: v.object({ text: v.string() }),
  annotations: { readOnlyHint: true },
  handler: async () => ({ resultType: 'complete', structuredContent: { text: 'x' } }),
});

const ai = defineAI({
  bot: 'shop',
  capabilities: [problem, faq, defineBrowserCapability({ name: 'openCart' })],
  permissions: ['orders:view'],
  can: async () => false,
  facts: { tier: { type: 'number', condition: 'fact.tier', resolve: async () => 1 } },
  welcome: [{ id: 'all', text: 'Hi' }],
  jev: { model: 'jev-test' },
  messages: {
    fr: {
      'capability.problem.title': 'Signaler un problème',
      'capability.problem.description': 'Un problème avec un achat',
      'capability.problem.input.kind.title': 'Quel problème ?',
      'capability.problem.input.kind.options.damaged': 'Abîmé',
      'capability.faq.title': 'Questions',
    },
  },
});

const texts = await createTexts('fr', 'en', { framework: () => undefined, app: ai.definition.messages });
const caller = (can: boolean): CapabilityCaller => ({
  sub: 'u1',
  facts: { 'can:orders:view': can },
});

describe('describeTools', () => {
  it('MCP fields in the request language; fact fills hidden; enums titled', () => {
    const [tool] = describeTools(ai, caller(true), texts, 'mcp');
    expect(tool).toMatchObject({
      name: 'problem',
      title: 'Signaler un problème',
      description: 'Un problème avec un achat',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      outputSchema: { type: 'object', properties: { received: { const: true } } },
    });
    expect(tool!.inputSchema.required).toEqual(['kind', 'text']);
    expect(tool!.inputSchema.properties).toEqual({
      kind: {
        type: 'string',
        title: 'Quel problème ?',
        oneOf: [
          { const: 'damaged', title: 'Abîmé' },
          { const: 'missing', title: 'missing' },
        ],
      },
      text: { type: 'string' },
    });
  });

  it('browser capabilities, false whens and disabled capabilities are absent', () => {
    expect(describeTools(ai, caller(true), texts, 'mcp').map((t) => t.name)).toEqual(['problem', 'faq']);
    expect(describeTools(ai, caller(false), texts, 'mcp').map((t) => t.name)).toEqual(['faq']);
    // a fact the adapter did not resolve denies
    expect(describeTools(ai, { ...caller(true), facts: {} }, texts, 'mcp').map((t) => t.name)).toEqual(['faq']);
    expect(describeTools(ai, caller(true), texts, 'mcp', ['faq']).map((t) => t.name)).toEqual(['problem']);
  });

  it("a capability offered in the chat only is absent; a capability over tables while one table is on", async () => {
    const pressed = defineCapability({
      name: 'pressed',
      inputSchema: v.object({}),
      outputSchema: v.object({}),
      annotations: { readOnlyHint: true },
      offeredOn: ['button'],
      handler: async () => ({ resultType: 'complete', structuredContent: {} }),
    });
    const rows = defineCapability({
      name: 'browse',
      inputSchema: v.object({ table: v.picklist(['orders', 'stock']) }),
      outputSchema: v.object({}),
      annotations: { readOnlyHint: true },
      tables: {
        orders: { when: { fact: 'can:orders:view', op: 'truthy' } },
        stock: { offeredOn: ['api', 'mcp'], when: { fact: 'can:admin', op: 'truthy' } },
      },
      handler: async () => ({ resultType: 'complete', structuredContent: {} }),
    });
    const both = defineAI({ ...ai.definition, capabilities: [faq, pressed, rows], messages: {} });
    const plain = await createTexts('fr', 'en', {
      framework: () => ({ 'capability.faq.title': 'Questions', 'capability.browse.title': 'Lister' }),
    });
    expect(describeTools(both, caller(true), plain, 'mcp').map((t) => t.name)).toEqual(['faq', 'browse']);
    // orders off by its when, stock by its when too: no table on
    expect(describeTools(both, caller(false), plain, 'mcp').map((t) => t.name)).toEqual(['faq']);
    // orders switched off by the editor
    expect(describeTools(both, caller(true), plain, 'mcp', ['browse.orders']).map((t) => t.name)).toEqual(['faq']);
    expect(describeTools(both, { sub: 'u1', facts: { 'can:admin': true } }, plain, 'mcp').map((t) => t.name)).toEqual([
      'faq',
      'browse',
    ]);
  });

  it('without a caller: the catalogue of server capabilities', () => {
    expect(describeTools(ai, null, texts, 'api').map((t) => t.name)).toEqual(['problem', 'faq']);
  });

  it('each place lists what is offered on it: not on mcp, an agent never sees it; the API does', async () => {
    const settle = defineCapability({
      name: 'settle',
      inputSchema: v.object({}),
      outputSchema: v.object({}),
      annotations: { readOnlyHint: false },
      offeredOn: ['chat', 'button', 'api'],
      handler: async () => ({ resultType: 'complete', structuredContent: {} }),
    });
    const withSettle = defineAI({
      ...ai.definition,
      capabilities: [...ai.definition.capabilities, settle],
      messages: { fr: { ...ai.definition.messages?.fr, 'capability.settle.title': 'Régler' } },
    });
    const settleTexts = await createTexts('fr', 'en', { framework: () => undefined, app: withSettle.definition.messages });
    expect(describeTools(withSettle, caller(true), settleTexts, 'mcp').map((t) => t.name)).toEqual(['problem', 'faq']);
    expect(describeTools(withSettle, caller(true), settleTexts, 'api').map((t) => t.name)).toEqual(['problem', 'faq', 'settle']);
    expect(describeTools(withSettle, null, settleTexts, 'api').map((t) => t.name)).toEqual(['problem', 'faq', 'settle']);
  });
});

describe('a capability offered on api and mcp only', () => {
  it('is a tool and an OpenAPI operation like any server capability, nested fields titled', async () => {
    const label = defineCapability({
      name: 'parcelLabel',
      inputSchema: v.object({
        lineIds: v.array(v.string()),
        box: v.object({ length: v.number() }),
      }),
      outputSchema: v.object({ labelId: v.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false },
      offeredOn: ['api', 'mcp'],
      handler: async () => ({ resultType: 'complete', structuredContent: { labelId: 'L1' } }),
    });
    const withLabel = defineAI({ ...ai.definition, capabilities: [...ai.definition.capabilities, label] });
    const labelTexts = await createTexts('fr', 'en', {
      framework: () => undefined,
      app: {
        fr: {
          ...ai.definition.messages?.fr,
          'capability.parcelLabel.title': 'Étiquette de colis',
          'capability.parcelLabel.input.box.fields.length.title': 'Longueur (cm)',
        },
      },
    });
    const tool = describeTools(withLabel, caller(true), labelTexts, 'mcp').find((t) => t.name === 'parcelLabel');
    expect(tool?.inputSchema).toMatchObject({
      required: ['lineIds', 'box'],
      properties: {
        lineIds: { type: 'array', items: { type: 'string' } },
        box: { type: 'object', properties: { length: { type: 'number', title: 'Longueur (cm)' } } },
      },
    });
    const paths = (toOpenApi(withLabel, { serverUrl: 'https://api.example.test/v1', basePath: 'ai', texts: labelTexts }) as {
      paths: Record<string, unknown>;
    }).paths;
    expect(Object.keys(paths)).toContain('/ai/parcelLabel');
  });
});

describe('paging fields', () => {
  it('every list titles limit, startAfter, hasMore, lastVisible from capability.paging; a nested limit stays its own', async () => {
    const orders = defineCapability({
      name: 'orders',
      inputSchema: v.object({ ...PageInputFields }),
      outputSchema: v.object({
        orders: v.array(v.object({ limit: v.number() })),
        ...PageOutputFields,
      }),
      annotations: { readOnlyHint: true },
      handler: async () => ({
        resultType: 'complete',
        structuredContent: { orders: [], hasMore: false, lastVisible: null },
      }),
    });
    const paged = defineAI({
      bot: 'shop',
      capabilities: [orders],
      can: async () => false,
      welcome: [{ id: 'all', text: 'Hi' }],
      jev: { model: 'jev-test' },
      messages: {
        en: {
          'capability.orders.title': 'Orders',
          'capability.paging.limit.title': 'Rows',
          'capability.paging.startAfter.title': 'After',
          'capability.paging.hasMore.title': 'More',
          'capability.paging.lastVisible.title': 'Next',
          'capability.orders.output.orders.fields.limit.title': 'Credit limit',
        },
      },
    });
    const en = await createTexts('en', 'en', { framework: () => undefined, app: paged.definition.messages });
    const [tool] = describeTools(paged, null, en, 'api');
    const input = tool!.inputSchema.properties as Record<string, { title?: string }>;
    const output = tool!.outputSchema!.properties as Record<string, Record<string, unknown>>;
    expect([input.limit?.title, input.startAfter?.title]).toEqual(['Rows', 'After']);
    expect([output.hasMore?.title, output.lastVisible?.title]).toEqual(['More', 'Next']);
    expect(output.orders).toMatchObject({ items: { properties: { limit: { title: 'Credit limit' } } } });
  });
});

describe('toOpenApi', () => {
  const doc = toOpenApi(ai, { serverUrl: 'https://api.example.test/v1', basePath: 'ai', texts }) as {
    openapi: string;
    servers: { url: string }[];
    paths: Record<string, { post: Record<string, unknown> }>;
  };

  it('one POST /ai/<name> per server capability', () => {
    expect(doc.openapi).toBe('3.1.0');
    expect(doc.servers[0]?.url).toBe('https://api.example.test/v1');
    expect(Object.keys(doc.paths)).toEqual(['/ai/problem', '/ai/faq']);
  });

  it("at the API's own public address, POST /<name>", () => {
    const own = toOpenApi(ai, { serverUrl: 'https://shop.example/api', basePath: '', texts }) as typeof doc;
    expect(own.servers[0]?.url).toBe('https://shop.example/api');
    expect(Object.keys(own.paths)).toEqual(['/problem', '/faq']);
  });

  it('operationId = name, summary = title, Idempotency-Key on writes only', () => {
    const post = doc.paths['/ai/problem']!.post;
    expect(post.operationId).toBe('problem');
    expect(post.summary).toBe('Signaler un problème');
    expect(post.parameters).toEqual([
      {
        name: 'Idempotency-Key',
        in: 'header',
        required: false,
        description: 'One per press, replayed for 24 h once completed; required, here or in the body field idempotencyKey.',
        schema: { type: 'string', minLength: 1, maxLength: 255, pattern: '^[\\x21-\\x7E]+$' },
      },
    ]);
    const body = (post as { requestBody: { content: { 'application/json': { schema: { properties: Record<string, unknown> } } } } })
      .requestBody.content['application/json'].schema.properties;
    expect(body.idempotencyKey).toMatchObject({ type: 'string', maxLength: 255 });
    expect(doc.paths['/ai/faq']!.post.parameters).toEqual([]);
  });

  it('arguments = inputSchema, structuredContent = outputSchema', () => {
    const post = doc.paths['/ai/problem']!.post as {
      requestBody: { content: { 'application/json': { schema: { properties: { arguments: unknown } } } } };
      responses: { '200': { content: { 'application/json': { schema: { oneOf: { properties: { structuredContent?: unknown } }[] } } } } };
    };
    const [tool] = describeTools(ai, null, texts, 'api');
    expect(post.requestBody.content['application/json'].schema.properties.arguments).toEqual(tool!.inputSchema);
    expect(post.responses['200'].content['application/json'].schema.oneOf[0]!.properties.structuredContent).toEqual(
      tool!.outputSchema
    );
  });
});
