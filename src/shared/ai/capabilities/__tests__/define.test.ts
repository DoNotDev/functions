// packages/functions/src/shared/ai/capabilities/__tests__/define.test.ts
// defineAI refuses at definition what would fail open or fail in front of a visitor: duplicate
// or reserved names, a when naming an undeclared fact, fills naming undeclared facts or no
// field, a required field the chatbot cannot ask, a password field, no unconditional welcome,
// actions naming no capability or an api one, a capability
// both api and browser, a named format inside a nested field; a capability over tables without a
// table or its input field, a button naming none of its chat tables, a table's when or approval
// that does not hold. A file field (aiFile) needs `files`, one storage folder, and `files` needs
// a file field. An api capability takes any input.

import * as v from 'valibot';
import { describe, expect, it, vi } from 'vitest';

import { AI_LIMITS } from '@donotdev/core/server';
import type { When } from '@donotdev/core/server';

import { defineAI, defineBrowserCapability, defineCapability } from '../define';
import type { AIDefinition, Capability, CapabilityInputSchema } from '../define';
import { aiFile } from '../files';

const done = async () => ({ resultType: 'complete' as const, structuredContent: { ok: true as const } });

function cap(
  name: string,
  inputSchema: CapabilityInputSchema = v.object({}),
  extra: { when?: When; fill?: Record<string, unknown> } = {}
): Capability {
  return defineCapability({
    name,
    inputSchema,
    outputSchema: v.object({ ok: v.literal(true) }),
    annotations: { readOnlyHint: true },
    // why: tests pass fills by field name without the schema's inferred key type
    ...(extra as { when?: When }),
    handler: done,
  });
}

function ai(over: Partial<AIDefinition<unknown>> = {}): AIDefinition<unknown> {
  return {
    bot: 'shop',
    capabilities: [cap('faq')],
    welcome: [{ id: 'all', text: 'Hi' }],
    can: async () => false,
    jev: { model: 'jev-test' },
    ...over,
  };
}

describe('defineCapability', () => {
  it('applies the MCP default annotations and emits JSON Schema 2020-12', () => {
    const c = defineCapability({
      name: 'bug',
      inputSchema: v.object({ text: v.string() }),
      outputSchema: v.object({ received: v.literal(true) }),
      handler: async () => ({ resultType: 'complete', structuredContent: { received: true } }),
    });
    expect(c.spec.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(c.spec.inputJson).toMatchObject({
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    });
  });

  it('refuses invalid and reserved names, and fills naming no field', () => {
    expect(() => cap('has space')).toThrow(/must match/);
    expect(() => cap('list')).toThrow(/reserved/);
    expect(() => cap('mcp')).toThrow(/reserved/);
    expect(() => cap('bug', v.object({}), { fill: { page: 'page' } })).toThrow(/not an input field/);
  });

  it('a browser capability has no handler and no output', () => {
    const b = defineBrowserCapability({ name: 'openCart' });
    expect(b.browser).toBe(true);
    expect(b.spec.handler).toBeUndefined();
    expect(b.spec.outputJson).toBeNull();
  });

  it('a browser capability changes nothing by default: read-only, not destructive, closed world', () => {
    expect(defineBrowserCapability({ name: 'openCart' }).spec.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    // its own hints still win
    expect(
      defineBrowserCapability({ name: 'openMail', annotations: { openWorldHint: true } }).spec.annotations.openWorldHint
    ).toBe(true);
  });
});

describe('defineAI', () => {
  it('accepts a valid definition and declares can: facts for the default levels, the app and the AI', () => {
    const registry = defineAI(
      ai({
        permissions: ['orders:view'],
        facts: { orderCount: { type: 'number', condition: 'fact.orderCount', resolve: async () => 0 } },
        capabilities: [
          cap('orders', v.object({}), { when: { all: [{ fact: 'can:orders:view', op: 'truthy' }, { fact: 'orderCount', op: 'gt', value: 0 }] } }),
          defineBrowserCapability({ name: 'openCart', when: { fact: 'can:signed-in', op: 'truthy' } }),
        ],
        welcome: [{ id: 'member', when: { fact: 'can:signed-in', op: 'truthy' }, text: 'Hello', actions: [{ name: 'orders' }] }, { id: 'all', text: 'Hi' }],
      })
    );
    expect(registry.get('orders')?.name).toBe('orders');
    expect(registry.facts.get('can:signed-in')).toBe('boolean');
    expect(registry.permissions).toEqual(['signed-in', 'admin', 'orders:view']);
  });

  it('refuses duplicate names', () => {
    expect(() => defineAI(ai({ capabilities: [cap('faq'), cap('faq')] }))).toThrow(/defined twice/);
  });

  it('refuses a when naming an undeclared fact (capability, welcome, typing)', () => {
    expect(() =>
      defineAI(ai({ capabilities: [cap('faq', v.object({}), { when: { fact: 'cartCount', op: 'truthy' } })] }))
    ).toThrow(/"cartCount" is not declared/);
    expect(() =>
      defineAI(ai({ welcome: [{ id: 'buyer', when: { fact: 'can:orders:view', op: 'truthy' }, text: 'x' }, { id: 'all', text: 'y' }] }))
    ).toThrow(/"can:orders:view" is not declared/);
    expect(() => defineAI(ai({ typing: { fact: 'vip', op: 'truthy' } }))).toThrow(/typing/);
  });

  it('refuses a required field that cannot be stepped, unless it is filled', () => {
    const nested = v.object({ address: v.object({ city: v.string() }) });
    expect(() => defineAI(ai({ capabilities: [cap('ship', nested)] }))).toThrow(
      /required field "address" cannot be asked/
    );
    const filled = defineCapability({
      name: 'ship',
      inputSchema: nested,
      outputSchema: v.object({ ok: v.literal(true) }),
      fill: { address: { fact: 'city' } },
      handler: done,
    });
    expect(() =>
      defineAI(ai({ capabilities: [filled], facts: { city: { type: 'string', condition: 'fact.city', resolve: async () => 'Paris' } } }))
    ).not.toThrow();
  });

  it('a capability kept out of the chat takes any input: lists and nested objects, never asked', () => {
    const label = defineCapability({
      name: 'parcelLabel',
      inputSchema: v.object({
        lineIds: v.array(v.pipe(v.string(), v.uuid())),
        box: v.object({ length: v.number(), width: v.number() }),
      }),
      outputSchema: v.object({ ok: v.literal(true) }),
      offeredOn: ['api', 'mcp'],
      handler: done,
    });
    expect(label.spec.offeredOn).toEqual(['api', 'mcp']);
    // the defaults: everywhere, a browser capability in the chat
    expect(cap('faq').spec.offeredOn).toEqual(['chat', 'button', 'api', 'mcp']);
    expect(defineBrowserCapability({ name: 'openCart' }).spec.offeredOn).toEqual(['chat', 'button']);
    expect(() => defineAI(ai({ capabilities: [cap('faq'), label] }))).not.toThrow();
    // the same input offered everywhere: the chat could not ask it
    expect(() => defineAI(ai({ capabilities: [cap('faq'), cap('parcelLabel', label.spec.inputSchema)] }))).toThrow(/required field "lineIds" cannot be asked/);
  });

  it('refuses a browser capability offered on api or mcp, and a button naming a capability not offered as one', () => {
    const cart = defineBrowserCapability({ name: 'openCart' });
    const both = { ...cart, spec: { ...cart.spec, offeredOn: ['button', 'api'] as const } };
    expect(() => defineAI(ai({ capabilities: [cap('faq'), both] }))).toThrow(/a browser capability is never offered on api or mcp/);
    const label = defineCapability({
      name: 'parcelLabel',
      inputSchema: v.object({}),
      outputSchema: v.object({ ok: v.literal(true) }),
      offeredOn: ['api', 'mcp'],
      handler: done,
    });
    const capabilities = [cap('faq'), label];
    expect(() => defineAI(ai({ capabilities, scope: [{ name: 'parcelLabel' }] }))).toThrow(
      /scope: action "parcelLabel" is not offered as a button/
    );
    expect(() =>
      defineAI(ai({ capabilities, welcome: [{ id: 'all', text: 'Hi', actions: [{ name: 'parcelLabel' }] }] }))
    ).toThrow(/welcome\[0\]: action "parcelLabel" is not offered as a button/);
  });

  it('refuses a named format or a password inside a nested field (checked at the top level only)', () => {
    const nested = (format: string) =>
      defineCapability({
        name: 'parcelLabel',
        inputSchema: v.object({ lines: v.array(v.object({ order: v.pipe(v.string(), v.metadata({ format })) })) }),
        outputSchema: v.object({ ok: v.literal(true) }),
        offeredOn: ['api', 'mcp'],
        handler: done,
      });
    const formats = { orderNumber: { pattern: '^KB-\\d{6}$' } };
    expect(() => defineAI(ai({ capabilities: [cap('faq'), nested('orderNumber')], formats }))).toThrow(
      /field "lines\[\]\.order" has format "orderNumber" inside a nested field/
    );
    expect(() => defineAI(ai({ capabilities: [cap('faq'), nested('password')] }))).toThrow(/format "password" inside a nested field/);
    // a JSON Schema format the converter emits (Valibot checks it) is fine at any depth
    expect(() => defineAI(ai({ capabilities: [cap('faq'), nested('uuid')] }))).not.toThrow();
  });

  it('accepts the elicitation subset and the app named formats', () => {
    const schema = v.object({
      email: v.pipe(v.string(), v.email()),
      when: v.pipe(v.string(), v.isoDate()),
      count: v.number(),
      ok: v.boolean(),
      kind: v.picklist(['a', 'b']),
      many: v.array(v.picklist(['x', 'y'])),
      order: v.pipe(v.string(), v.metadata({ format: 'orderNumber' })),
    });
    expect(() =>
      defineAI(ai({ capabilities: [cap('form', schema)], formats: { orderNumber: { pattern: '^KB-\\d{6}$' } } }))
    ).not.toThrow();
    expect(() => defineAI(ai({ capabilities: [cap('form', schema)] }))).toThrow(/"order" cannot be asked/);
  });

  it('refuses a password field', () => {
    const schema = v.object({ pw: v.optional(v.pipe(v.string(), v.metadata({ format: 'password' }))) });
    expect(() => defineAI(ai({ capabilities: [cap('login', schema)] }))).toThrow(/password/);
  });

  it('refuses a fill naming an undeclared fact', () => {
    const c = defineCapability({
      name: 'bug',
      inputSchema: v.object({ tier: v.string() }),
      outputSchema: v.object({ ok: v.literal(true) }),
      fill: { tier: { fact: 'tier' } },
      handler: done,
    });
    expect(() => defineAI(ai({ capabilities: [c] }))).toThrow(/undeclared fact "tier"/);
  });

  it('refuses a conditional last welcome, unknown actions and app facts named can:', () => {
    expect(() => defineAI(ai({ welcome: [{ id: 'member', when: { fact: 'can:signed-in', op: 'truthy' }, text: 'x' }] }))).toThrow(
      /last variant/
    );
    expect(() => defineAI(ai({ scope: [{ name: 'nope' }] }))).toThrow(/names no capability/);
    expect(() =>
      defineAI(ai({ facts: { 'can:vip': { type: 'boolean', condition: 'fact.vip', resolve: async () => true } } }))
    ).toThrow(/reserved for can\(\)/);
  });

  it('warns on a welcome line over WELCOME_TEXT_MAX in any language, never refuses it (W9)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const short = "Hi, I'm So Hee's AI assistant, here to help:";
    const long = 'x'.repeat(AI_LIMITS.WELCOME_TEXT_MAX + 1);
    const welcome = [{ id: 'guest', text: 'welcome.guest' }];
    expect(() => defineAI(ai({ welcome, messages: { en: { 'welcome.guest': 'x'.repeat(AI_LIMITS.WELCOME_TEXT_MAX) } } }))).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
    expect(() => defineAI(ai({ welcome, messages: { en: { 'welcome.guest': short }, fr: { 'welcome.guest': `${short}\n${long}` } } }))).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain(
      `welcome[0] "welcome.guest" (fr): a line of ${AI_LIMITS.WELCOME_TEXT_MAX + 1} characters, ${AI_LIMITS.WELCOME_TEXT_MAX} recommended`
    );
    warn.mockRestore();
  });

  it('refuses a welcome variant without a valid, unique id (the editor overrides are keyed by it)', () => {
    const variant = (id: unknown, when?: When) => ({ id: id as string, text: 'x', ...(when ? { when } : {}) });
    const signedIn: When = { fact: 'can:signed-in', op: 'truthy' };
    expect(() => defineAI(ai({ welcome: [variant('member', signedIn), variant('all')] }))).not.toThrow();
    expect(() => defineAI(ai({ welcome: [variant(undefined)] }))).toThrow(/welcome\[0\]: id must match/);
    expect(() => defineAI(ai({ welcome: [variant('has space')] }))).toThrow(/welcome\[0\]: id must match/);
    expect(() => defineAI(ai({ welcome: [variant('all', signedIn), variant('all')] }))).toThrow(
      /welcome\[1\]: id "all" is used twice/
    );
  });

  it('accepts personas setting every permission, with declared facts of their type', () => {
    const registry = defineAI(
      ai({
        permissions: ['pro'],
        facts: { orderCount: { type: 'number', condition: 'fact.orderCount', resolve: async () => 0 } },
        personas: [
          { id: 'guest', label: 'persona.guest', facts: { 'can:signed-in': false, 'can:admin': false, 'can:pro': false, orderCount: 0 } },
          // a count left out: the conditions naming it depend on the caller
          { id: 'pro', label: 'persona.pro', facts: { 'can:signed-in': true, 'can:admin': false, 'can:pro': true } },
        ],
      })
    );
    expect(registry.definition.personas?.map((p) => p.id)).toEqual(['guest', 'pro']);
  });

  it('refuses a persona with a bad or duplicate id, no label, an undeclared or mistyped fact, or a permission unset', () => {
    const all = { 'can:signed-in': false, 'can:admin': false };
    const define = (personas: unknown) =>
      // why: the cases are invalid on purpose (a JavaScript app is not type-checked)
      () => defineAI(ai({ personas: personas as AIDefinition<unknown>['personas'] }));
    expect(define([{ id: 'a b', label: 'x', facts: all }])).toThrow(/personas\[0\]: id must match/);
    expect(define([{ id: 'a', label: 'x', facts: all }, { id: 'a', label: 'y', facts: all }])).toThrow(
      /personas\[1\]: id "a" is used twice/
    );
    expect(define([{ id: 'a', label: '', facts: all }])).toThrow(/personas\[0\]: label must be a text key/);
    expect(define([{ id: 'a', label: 'x', facts: { ...all, vip: true } }])).toThrow(/fact "vip" is not declared/);
    expect(define([{ id: 'a', label: 'x', facts: { ...all, 'can:admin': 'yes' } }])).toThrow(/"can:admin" is a boolean/);
    expect(define([{ id: 'a', label: 'x', facts: { 'can:signed-in': true } }])).toThrow(
      /personas\[0\]: fact "can:admin" is not set/
    );
  });

  it('refuses a fact without a condition text and a persona with an empty access text', () => {
    // why: the cases are invalid on purpose (a JavaScript app is not type-checked)
    const noCondition = { orderCount: { type: 'number', condition: '', resolve: async () => 0 } } as unknown as AIDefinition<unknown>['facts'];
    expect(() => defineAI(ai({ facts: noCondition }))).toThrow(/fact "orderCount": condition must be a text key/);
    const personas = [
      { id: 'a', label: 'x', access: '', facts: { 'can:signed-in': true, 'can:admin': false } },
    ] as AIDefinition<unknown>['personas'];
    expect(() => defineAI(ai({ personas }))).toThrow(/personas\[0\]: access must be a text key/);
  });

  it('refuses approval on a read-only capability', () => {
    const c = defineCapability({
      name: 'peek',
      inputSchema: v.object({}),
      outputSchema: v.object({ ok: v.literal(true) }),
      annotations: { readOnlyHint: true },
      approval: { ttlMs: 1000 },
      handler: done,
    });
    expect(() => defineAI(ai({ capabilities: [c] }))).toThrow(/approval/);
  });
});

describe('a capability over tables', () => {
  const rows = (tables: Parameters<typeof defineCapability>[0]['tables'], inputSchema: CapabilityInputSchema = v.object({ table: v.picklist(['orders', 'notes']) })) =>
    defineCapability({
      name: 'browse',
      inputSchema,
      outputSchema: v.object({ ok: v.literal(true) }),
      annotations: { readOnlyHint: true },
      tables,
      handler: done,
    });

  it('needs at least one table and a table input field', () => {
    expect(() => rows({})).toThrow(/tables is empty/);
    expect(() => rows({ orders: {} }, v.object({}))).toThrow(/needs a "table" input field/);
  });

  it('a button names one of its tables offered as a button; per-table whens are checked; approvals are per table', () => {
    const browse = rows({ orders: { when: { fact: 'can:orders:view', op: 'truthy' } }, notes: { offeredOn: ['api', 'mcp'] } });
    const permissions = ['orders:view'];
    expect(() => defineAI(ai({ capabilities: [cap('faq'), browse], permissions, scope: [{ name: 'browse', arguments: { table: 'orders' } }] }))).not.toThrow();
    expect(() => defineAI(ai({ capabilities: [cap('faq'), browse], permissions, scope: [{ name: 'browse' }] }))).toThrow(
      /scope: action "browse" names no table of it/
    );
    expect(() =>
      defineAI(ai({ capabilities: [cap('faq'), browse], permissions, scope: [{ name: 'browse', arguments: { table: 'notes' } }] }))
    ).toThrow(/action "browse.notes" is not offered as a button/);
    expect(() => defineAI(ai({ capabilities: [cap('faq'), browse] }))).toThrow(/table "orders" when/);
    const carded = rows({ orders: { actions: [{ name: 'nope', fields: { purchase: 'id' } }] } });
    expect(() => defineAI(ai({ capabilities: [cap('faq'), carded] }))).toThrow(
      /table "orders" card actions: action "nope" names no capability/
    );
    const readApproval = rows({ orders: { approval: { ttlMs: 1000 } } });
    expect(() => defineAI(ai({ capabilities: [cap('faq'), readApproval] }))).toThrow(
      /table "orders": approval needs a writing capability/
    );
  });
});

describe('defineCapability: file arguments', () => {
  const photo = aiFile({ accept: ['image/jpeg'], maxSize: 1000 });
  const snap = (inputSchema: CapabilityInputSchema, files?: string) =>
    defineCapability({
      name: 'snap',
      inputSchema,
      outputSchema: v.object({ ok: v.literal(true) }),
      annotations: { readOnlyHint: false },
      ...(files !== undefined ? { files } : {}),
      handler: done,
    });

  it('a file field, or an array of files, needs files; files needs a file field', () => {
    expect(() => snap(v.object({ photo }))).toThrow(/file fields need files/);
    expect(() => snap(v.object({ photos: v.pipe(v.array(photo), v.maxLength(2)) }))).toThrow(/file fields need files/);
    expect(() => snap(v.object({ text: v.string() }), 'ai_reports')).toThrow(/files is set but no input field takes a file/);
    const ok = snap(v.object({ photo: v.optional(photo) }), 'ai_reports');
    expect(ok.spec.files).toMatchObject({ folder: 'ai_reports', fields: { photo: { max: 1, multiple: false } } });
    expect(snap(v.object({ text: v.string() })).spec.files).toBeUndefined();
  });

  it('files is one storage folder: no separator, no dot segment, not empty', () => {
    const input = v.object({ photo });
    for (const folder of ['a/b', '/a', '..', '.', '', 'a b']) expect(() => snap(input, folder), folder).toThrow(/is not one storage folder/);
    expect(() => snap(input, 'ai_reports')).not.toThrow();
  });
});
