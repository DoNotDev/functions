// packages/functions/src/shared/ai/capabilities/__tests__/caller.test.ts
// The facts of one caller: can:<p> is the app's can() (the framework never decides it), an
// agent's the same as its user's; facts resolved lazily once; a throwing or mistyped resolver is
// UNRESOLVED and denies.

import { describe, expect, it, vi } from 'vitest';

import type { CallerIdentity } from '@donotdev/core/server';

import { createFactResolver } from '../caller';
import type { AIRegistry, FactDeclaration } from '../define';
import { evaluateWhen, UNRESOLVED } from '../when';

const DECLARED = ['orders:view', 'ai:approve'];
const user: CallerIdentity = { sub: 'u1' };

/** A registry with only what fact resolution reads (no schemas needed). */
function registry(
  facts: Record<string, FactDeclaration<unknown>>,
  can: (permission: string, identity: CallerIdentity, platform: unknown) => Promise<boolean> = async () => false
): AIRegistry<unknown> {
  // why: createFactResolver reads permissions, definition.can and definition.facts only
  return {
    permissions: DECLARED,
    definition: { facts, can },
  } as unknown as AIRegistry<unknown>;
}

describe('createFactResolver', () => {
  it('can:<p> is the app\'s can() answer, for declared permissions only', async () => {
    const can = vi.fn(async (p: string) => p === 'orders:view');
    const facts = await createFactResolver(registry({}, can), user, 'platform').resolve([
      'can:orders:view',
      'can:ai:approve',
      'can:undeclared',
    ]);
    expect(facts.get('can:orders:view')).toBe(true);
    expect(facts.get('can:ai:approve')).toBe(false);
    expect(facts.get('can:undeclared')).toBe(UNRESOLVED);
    expect(can).toHaveBeenCalledWith('orders:view', user, 'platform');
    expect(can).not.toHaveBeenCalledWith('undeclared', expect.anything(), expect.anything());
  });

  it('an agent holds exactly what the app grants its user', async () => {
    const agent: CallerIdentity = { sub: 'u1', act: { sub: 'client-1' } };
    const can = vi.fn(async (p: string) => p === 'orders:view');
    const facts = await createFactResolver(registry({}, can), agent, null).resolve([
      'can:orders:view',
      'can:ai:approve',
    ]);
    expect(facts.get('can:orders:view')).toBe(true);
    expect(facts.get('can:ai:approve')).toBe(false);
    expect(can).toHaveBeenCalledWith('orders:view', agent, null);
  });

  it('a throwing can() is UNRESOLVED and denies', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const can = async () => {
      throw new Error('auth service down');
    };
    const facts = await createFactResolver(registry({}, can), user, null).resolve(['can:orders:view']);
    expect(facts.get('can:orders:view')).toBe(UNRESOLVED);
    expect(evaluateWhen({ not: { fact: 'can:orders:view', op: 'truthy' } }, facts)).toBe(false);
  });

  it('resolves each app fact once, only when named', async () => {
    const resolve = vi.fn(async () => 2);
    const resolver = createFactResolver(registry({ orderCount: { type: 'number', resolve } }), user, 'platform');
    expect(resolve).not.toHaveBeenCalled();
    await Promise.all([resolver.resolve(['orderCount']), resolver.resolve(['orderCount'])]);
    await resolver.resolve(['orderCount']);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith(user, 'platform');
    expect(resolver.caller().facts.orderCount).toBe(2);
  });

  it('a throwing resolver is UNRESOLVED and denies even under not', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const resolver = createFactResolver(
      registry({
        orderCount: {
          type: 'number',
          condition: 'fact.orderCount',
          resolve: async () => {
            throw new Error('db down');
          },
        },
      }),
      user,
      null
    );
    const facts = await resolver.resolve(['orderCount']);
    expect(facts.get('orderCount')).toBe(UNRESOLVED);
    expect(evaluateWhen({ not: { fact: 'orderCount', op: 'gt', value: 0 } }, facts)).toBe(false);
    expect('orderCount' in resolver.caller().facts).toBe(false);
  });

  it('a value of the wrong type is UNRESOLVED', async () => {
    const resolver = createFactResolver(
      registry({ orderCount: { type: 'number', condition: 'fact.orderCount', resolve: async () => '2' } }),
      user,
      null
    );
    expect((await resolver.resolve(['orderCount'])).get('orderCount')).toBe(UNRESOLVED);
  });
});
