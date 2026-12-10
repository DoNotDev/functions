// packages/functions/src/shared/ai/capabilities/__tests__/define.test.ts
// defineAI refuses at definition what would fail open or fail in front of a visitor: duplicate
// or reserved names, a when naming an undeclared fact, fills naming undeclared facts or no
// field, a required field the chatbot cannot ask, a password field, no unconditional welcome,
// a welcome line over WELCOME_TEXT_MAX, actions naming no capability.

import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { AI_LIMITS } from '@donotdev/core/server';
import type { When } from '@donotdev/core/server';

import { defineAI, defineBrowserCapability, defineCapability } from '../define';
import type { AIDefinition, Capability, CapabilityInputSchema } from '../define';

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
    welcome: [{ text: 'Hi' }],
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
});

describe('defineAI', () => {
  it('accepts a valid definition and declares can: facts for the default levels, the app and the AI', () => {
    const registry = defineAI(
      ai({
        permissions: ['orders:view'],
        facts: { orderCount: { type: 'number', resolve: async () => 0 } },
        capabilities: [
          cap('orders', v.object({}), { when: { all: [{ fact: 'can:orders:view', op: 'truthy' }, { fact: 'orderCount', op: 'gt', value: 0 }] } }),
          defineBrowserCapability({ name: 'openCart', when: { fact: 'can:signed-in', op: 'truthy' } }),
        ],
        welcome: [{ when: { fact: 'can:signed-in', op: 'truthy' }, text: 'Hello', actions: [{ name: 'orders' }] }, { text: 'Hi' }],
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
      defineAI(ai({ welcome: [{ when: { fact: 'can:orders:view', op: 'truthy' }, text: 'x' }, { text: 'y' }] }))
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
      defineAI(ai({ capabilities: [filled], facts: { city: { type: 'string', resolve: async () => 'Paris' } } }))
    ).not.toThrow();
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
    expect(() => defineAI(ai({ welcome: [{ when: { fact: 'can:signed-in', op: 'truthy' }, text: 'x' }] }))).toThrow(
      /last variant/
    );
    expect(() => defineAI(ai({ scope: [{ name: 'nope' }] }))).toThrow(/names no capability/);
    expect(() =>
      defineAI(ai({ facts: { 'can:vip': { type: 'boolean', resolve: async () => true } } }))
    ).toThrow(/reserved for can\(\)/);
  });

  it('refuses a welcome line over WELCOME_TEXT_MAX in any language (W9)', () => {
    const short = "Hi, I'm So Hee's AI assistant, here to help:";
    const long = 'x'.repeat(AI_LIMITS.WELCOME_TEXT_MAX + 1);
    const welcome = [{ text: 'welcome.guest' }];
    expect(() => defineAI(ai({ welcome, messages: { en: { 'welcome.guest': short }, fr: { 'welcome.guest': `${short}\n${short}` } } }))).not.toThrow();
    expect(() => defineAI(ai({ welcome, messages: { en: { 'welcome.guest': short }, fr: { 'welcome.guest': `${short}\n${long}` } } }))).toThrow(
      `welcome[0] "welcome.guest" (fr): a line of ${AI_LIMITS.WELCOME_TEXT_MAX + 1} characters, at most ${AI_LIMITS.WELCOME_TEXT_MAX}`
    );
    // exactly the cap passes
    expect(() => defineAI(ai({ welcome, messages: { en: { 'welcome.guest': 'x'.repeat(AI_LIMITS.WELCOME_TEXT_MAX) } } }))).not.toThrow();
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
