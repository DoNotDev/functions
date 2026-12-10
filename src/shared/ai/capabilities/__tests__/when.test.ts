// packages/functions/src/shared/ai/capabilities/__tests__/when.test.ts
// `when` fails closed: validation refuses undeclared facts, missing ops and type mismatches; at
// run time a named fact that did not resolve makes the whole condition false, whatever the
// operator (`not`, `neq`, `falsy` included).

import { describe, expect, it } from 'vitest';

import type { FactValue, When } from '@donotdev/core/server';

import { evaluateWhen, UNRESOLVED, validateWhen, whenFacts } from '../when';
import type { FactType } from '../when';

const declared = new Map<string, FactType>([
  ['signedIn', 'boolean'],
  ['role', 'string'],
  ['can:orders:view', 'boolean'],
  ['orderCount', 'number'],
  ['status', 'string'],
]);

const facts = (
  entries: Record<string, FactValue | typeof UNRESOLVED>
): Map<string, FactValue | typeof UNRESOLVED> => new Map(Object.entries(entries));

describe('validateWhen', () => {
  it('accepts a valid condition', () => {
    const when: When = {
      all: [
        { fact: 'can:orders:view', op: 'truthy' },
        { fact: 'orderCount', op: 'gt', value: 0 },
        { not: { fact: 'status', op: 'in', value: ['blocked', null] } },
      ],
    };
    expect(validateWhen(when, declared)).toEqual([]);
  });

  it('refuses an undeclared fact', () => {
    expect(validateWhen({ fact: 'cartCount', op: 'truthy' }, declared)).toEqual([
      'when: fact "cartCount" is not declared',
    ]);
  });

  it('refuses a leaf without op, and an unknown op', () => {
    expect(validateWhen({ fact: 'signedIn' } as unknown as When, declared)[0]).toMatch(/has no op/);
    expect(
      validateWhen({ fact: 'signedIn', op: 'is' } as unknown as When, declared)[0]
    ).toMatch(/unknown op/);
  });

  it('refuses an op that does not fit the fact type', () => {
    expect(validateWhen({ fact: 'role', op: 'gt', value: 1 }, declared)[0]).toMatch(/needs a number/);
    expect(validateWhen({ fact: 'orderCount', op: 'eq', value: 'x' }, declared)[0]).toMatch(
      /is a number/
    );
    expect(validateWhen({ fact: 'status', op: 'in', value: [] }, declared)[0]).toMatch(/non-empty/);
  });

  it('refuses empty all / any and reports nested paths', () => {
    expect(validateWhen({ all: [] }, declared)).toEqual(['when.all: empty']);
    expect(
      validateWhen({ any: [{ not: { fact: 'nope', op: 'falsy' } }] }, declared)
    ).toEqual(['when.any[0].not: fact "nope" is not declared']);
  });
});

describe('evaluateWhen', () => {
  it('evaluates the operators on resolved facts', () => {
    const f = facts({ orderCount: 3, status: 'open', signedIn: true });
    expect(evaluateWhen({ fact: 'orderCount', op: 'gte', value: 3 }, f)).toBe(true);
    expect(evaluateWhen({ fact: 'orderCount', op: 'lt', value: 3 }, f)).toBe(false);
    expect(evaluateWhen({ fact: 'status', op: 'in', value: ['open', 'paid'] }, f)).toBe(true);
    expect(evaluateWhen({ fact: 'status', op: 'neq', value: 'paid' }, f)).toBe(true);
    expect(evaluateWhen({ any: [{ fact: 'signedIn', op: 'falsy' }, { fact: 'orderCount', op: 'eq', value: 3 }] }, f)).toBe(true);
  });

  it.each<[string, When]>([
    ['not', { not: { fact: 'orderCount', op: 'gt', value: 0 } }],
    ['neq', { fact: 'orderCount', op: 'neq', value: 5 }],
    ['falsy', { fact: 'orderCount', op: 'falsy' }],
    ['any with a true sibling', { any: [{ fact: 'signedIn', op: 'truthy' }, { fact: 'orderCount', op: 'falsy' }] }],
  ])('an unresolved fact denies under %s', (_label, when) => {
    expect(evaluateWhen(when, facts({ signedIn: true, orderCount: UNRESOLVED }))).toBe(false);
  });

  it('an absent fact denies like an unresolved one', () => {
    expect(evaluateWhen({ not: { fact: 'orderCount', op: 'truthy' } }, facts({}))).toBe(false);
  });

  it('a null fact is a value, not a failure', () => {
    expect(evaluateWhen({ fact: 'status', op: 'eq', value: null }, facts({ status: null }))).toBe(true);
  });

  it('can: leaves are truthy / falsy facts', () => {
    const leaf: When = { fact: 'can:orders:view', op: 'truthy' };
    expect(evaluateWhen(leaf, facts({ 'can:orders:view': true }))).toBe(true);
    expect(evaluateWhen(leaf, facts({ 'can:orders:view': false }))).toBe(false);
  });

  it('whenFacts lists every named fact', () => {
    expect([...whenFacts({ all: [{ fact: 'a', op: 'truthy' }, { not: { fact: 'b', op: 'falsy' } }] })]).toEqual(['a', 'b']);
  });
});
