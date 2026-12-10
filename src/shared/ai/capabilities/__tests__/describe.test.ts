// packages/functions/src/shared/ai/capabilities/__tests__/describe.test.ts
// The description: MCP tool fields in the request language, fact-filled fields hidden, enums as
// titled oneOf, browser capabilities and capabilities whose when is false (or disabled) absent;
// the OpenAPI mapping (path /ai/<name>, operationId, summary, Idempotency-Key on writes,
// arguments = inputSchema, structuredContent = outputSchema).

import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import type { Caller } from '@donotdev/core/server';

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
  facts: { tier: { type: 'number', resolve: async () => 1 } },
  welcome: [{ text: 'Hi' }],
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
const caller = (can: boolean): Caller => ({
  sub: 'u1',
  facts: { 'can:orders:view': can },
});

describe('describeTools', () => {
  it('MCP fields in the request language; fact fills hidden; enums titled', () => {
    const [tool] = describeTools(ai, caller(true), texts);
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
    expect(describeTools(ai, caller(true), texts).map((t) => t.name)).toEqual(['problem', 'faq']);
    expect(describeTools(ai, caller(false), texts).map((t) => t.name)).toEqual(['faq']);
    // a fact the adapter did not resolve denies
    expect(describeTools(ai, { ...caller(true), facts: {} }, texts).map((t) => t.name)).toEqual(['faq']);
    expect(describeTools(ai, caller(true), texts, ['faq']).map((t) => t.name)).toEqual(['problem']);
  });

  it('without a caller: the catalogue of server capabilities', () => {
    expect(describeTools(ai, null, texts).map((t) => t.name)).toEqual(['problem', 'faq']);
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
      welcome: [{ text: 'Hi' }],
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
    const [tool] = describeTools(paged, null, en);
    const input = tool!.inputSchema.properties as Record<string, { title?: string }>;
    const output = tool!.outputSchema!.properties as Record<string, Record<string, unknown>>;
    expect([input.limit?.title, input.startAfter?.title]).toEqual(['Rows', 'After']);
    expect([output.hasMore?.title, output.lastVisible?.title]).toEqual(['More', 'Next']);
    expect(output.orders).toMatchObject({ items: { properties: { limit: { title: 'Credit limit' } } } });
  });
});

describe('toOpenApi', () => {
  const doc = toOpenApi(ai, { serverUrl: 'https://api.example.test/v1', texts }) as {
    openapi: string;
    servers: { url: string }[];
    paths: Record<string, { post: Record<string, unknown> }>;
  };

  it('one POST /ai/<name> per server capability', () => {
    expect(doc.openapi).toBe('3.1.0');
    expect(doc.servers[0]?.url).toBe('https://api.example.test/v1');
    expect(Object.keys(doc.paths)).toEqual(['/ai/problem', '/ai/faq']);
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
    const [tool] = describeTools(ai, null, texts);
    expect(post.requestBody.content['application/json'].schema.properties.arguments).toEqual(tool!.inputSchema);
    expect(post.responses['200'].content['application/json'].schema.oneOf[0]!.properties.structuredContent).toEqual(
      tool!.outputSchema
    );
  });
});
