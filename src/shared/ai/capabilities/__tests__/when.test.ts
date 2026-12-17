// packages/functions/src/shared/ai/capabilities/__tests__/when.test.ts
// `when` fails closed: validation refuses undeclared facts, missing ops and type mismatches; at
// run time a named fact that did not resolve makes the whole condition false, whatever the
// operator (`not`, `neq`, `falsy` included).

import { describe, expect, it } from 'vitest';

import type { FactValue, When } from '@donotdev/core/server';

import { describeWhen, evaluateWhen, UNRESOLVED, validateWhen, whenFacts, whenHoldsFor, whenSettledFor } from '../when';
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

describe('whenHoldsFor (personas)', () => {
  const ordersShown: When = { all: [{ fact: 'can:orders:view', op: 'truthy' }, { fact: 'orderCount', op: 'gt', value: 0 }] };

  it('no condition holds for every preset', () => {
    expect(whenHoldsFor(undefined, {})).toBe(true);
  });

  it('every named fact set: the same answer as a caller with those facts', () => {
    expect(whenHoldsFor(ordersShown, { 'can:orders:view': true, orderCount: 2 })).toBe(true);
    expect(whenHoldsFor(ordersShown, { 'can:orders:view': false, orderCount: 2 })).toBe(false);
    expect(whenHoldsFor({ not: { fact: 'status', op: 'eq', value: null } }, { status: null })).toBe(false);
  });

  it('a named fact the preset leaves out: null (it depends on the caller), never a guess', () => {
    expect(whenHoldsFor(ordersShown, { 'can:orders:view': true })).toBeNull();
    // even where the set facts alone would decide: one rule, the caller's evaluation
    expect(whenHoldsFor(ordersShown, { 'can:orders:view': false })).toBeNull();
  });

  it('a prototype name is not a set fact', () => {
    expect(whenHoldsFor({ fact: 'constructor', op: 'truthy' }, {})).toBeNull();
  });
});

describe('whenSettledFor (some facts set)', () => {
  const ordersShown: When = { all: [{ fact: 'can:orders:view', op: 'truthy' }, { fact: 'orderCount', op: 'gt', value: 0 }] };

  it('every named fact set: whenHoldsFor', () => {
    expect(whenSettledFor(undefined, {})).toBe(true);
    expect(whenSettledFor(ordersShown, { 'can:orders:view': true, orderCount: 2 })).toBe(true);
    expect(whenSettledFor(ordersShown, { 'can:orders:view': false, orderCount: 2 })).toBe(false);
  });

  it('false when the set facts make it false whatever the others', () => {
    expect(whenSettledFor(ordersShown, { 'can:orders:view': false })).toBe(false);
    expect(whenSettledFor({ any: [{ fact: 'signedIn', op: 'truthy' }, { fact: 'role', op: 'eq', value: 'admin' }] }, { signedIn: false })).toBeNull();
    expect(whenSettledFor({ not: { any: [{ fact: 'signedIn', op: 'truthy' }, { fact: 'orderCount', op: 'gt', value: 0 }] } }, { signedIn: true })).toBe(false);
  });

  it('never true with a fact left out: an unresolved fact makes the caller\'s condition false', () => {
    expect(whenSettledFor(ordersShown, { 'can:orders:view': true })).toBeNull();
    expect(whenSettledFor({ any: [{ fact: 'signedIn', op: 'truthy' }, { fact: 'orderCount', op: 'gt', value: 0 }] }, { signedIn: true })).toBeNull();
  });
});

describe('describeWhen', () => {
  it('writes a condition as one line, with the facts and values as the code names them', () => {
    expect(describeWhen({ fact: 'can:pro', op: 'truthy' })).toBe('can:pro');
    expect(describeWhen({ fact: 'can:signed-in', op: 'falsy' })).toBe('!can:signed-in');
    expect(describeWhen({ fact: 'status', op: 'in', value: ['a', null] })).toBe('status in ["a",null]');
    expect(
      describeWhen({
        all: [
          { fact: 'can:pro', op: 'truthy' },
          { any: [{ fact: 'orderCount', op: 'gt', value: 0 }, { fact: 'role', op: 'eq', value: 'vip' }] },
        ],
      })
    ).toBe('can:pro and (orderCount > 0 or role = "vip")');
    expect(describeWhen({ not: { all: [{ fact: 'a', op: 'truthy' }, { fact: 'b', op: 'lte', value: 3 }] } })).toBe(
      'not (a and b <= 3)'
    );
  });
});
