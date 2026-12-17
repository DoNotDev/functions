// packages/functions/src/shared/ai/capabilities/when.ts

/**
 * @fileoverview The `when` condition: validation at definition, fail-closed evaluation at run time
 * @description A `When` is the one condition of a capability (and of a welcome variant, typing,
 * an action). It is evaluated by the server only (for a caller, or for a persona's preset facts:
 * `whenHoldsFor`, the same evaluation; `whenSettledFor` when some facts are left open, three-
 * valued). It fails closed twice: `defineAI` refuses a
 * condition naming an undeclared fact or comparing a fact with the wrong type, and at run time a
 * named fact that did not resolve (resolver threw, wrong type, absent) makes the WHOLE condition
 * false, so `not`, `neq` and `falsy` can never turn a missing fact into access. (The V1 browser
 * conditions compared a missing fact as null, which made those three hold.)
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import type { FactValue, When } from '@donotdev/core/server';

/** A declared fact's type. `can:<p>` facts (the app's `can()`) are boolean. */
export type FactType = 'boolean' | 'number' | 'string';

/** The value of a fact that failed to resolve. Any condition naming it is false. */
export const UNRESOLVED: unique symbol = Symbol('unresolved');

/** Resolved facts of one caller; {@link UNRESOLVED} (or absence) = failed to resolve. */
export type FactMap = ReadonlyMap<string, FactValue | typeof UNRESOLVED>;

const COMPARE_OPS = new Set(['eq', 'neq']);
const NUMBER_OPS = new Set(['gt', 'gte', 'lt', 'lte']);
const PRESENCE_OPS = new Set(['truthy', 'falsy']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fitsType(value: unknown, type: FactType): boolean {
  // null is the one value any fact may be compared with ("no status yet")
  return value === null || typeof value === type;
}

/**
 * Every problem of a condition against the declared facts: an undeclared fact, a leaf without a
 * valid op, a value not fitting the fact's type (`gt`…`lte` need a number fact), an empty `all` /
 * `any` (whose meaning would be a silent true / false), an unknown shape.
 *
 * @param when - The condition
 * @param declared - Declared fact name → type (built-in facts included)
 * @param path - Where the condition sits, prefixed to each problem
 * @returns Problems, empty when valid
 */
export function validateWhen(
  when: When,
  declared: ReadonlyMap<string, FactType>,
  path = 'when'
): string[] {
  const node: unknown = when;
  if (!isRecord(node)) return [`${path}: not a condition`];
  if ('all' in node || 'any' in node) {
    const key = 'all' in node ? 'all' : 'any';
    const list = node[key];
    if (!Array.isArray(list)) return [`${path}.${key}: not a list`];
    if (list.length === 0) return [`${path}.${key}: empty`];
    return (list as When[]).flatMap((child, i) =>
      validateWhen(child, declared, `${path}.${key}[${i}]`)
    );
  }
  if ('not' in node) return validateWhen(node.not as When, declared, `${path}.not`);
  if (typeof node.fact !== 'string') return [`${path}: not a condition`];
  const type = declared.get(node.fact);
  if (!type) return [`${path}: fact "${node.fact}" is not declared`];
  const op = node.op;
  if (typeof op !== 'string') return [`${path}: fact "${node.fact}" has no op`];
  if (PRESENCE_OPS.has(op)) return [];
  if (COMPARE_OPS.has(op))
    return fitsType(node.value, type)
      ? []
      : [`${path}: "${node.fact}" is a ${type}, compared with ${JSON.stringify(node.value)}`];
  if (NUMBER_OPS.has(op))
    return type === 'number' && typeof node.value === 'number'
      ? []
      : [`${path}: "${op}" needs a number fact and value ("${node.fact}" is a ${type})`];
  if (op === 'in')
    return Array.isArray(node.value) &&
      node.value.length > 0 &&
      node.value.every((item) => fitsType(item, type))
      ? []
      : [`${path}: "in" needs a non-empty list of ${type} values`];
  return [`${path}: unknown op "${op}"`];
}

/**
 * The facts a condition names (to resolve only those).
 *
 * @param when - The condition
 * @param into - Set to add to
 * @returns The set of fact names
 */
export function whenFacts(when: When, into: Set<string> = new Set()): Set<string> {
  if ('all' in when) for (const child of when.all) whenFacts(child, into);
  else if ('any' in when) for (const child of when.any) whenFacts(child, into);
  else if ('not' in when) whenFacts(when.not, into);
  else into.add(when.fact);
  return into;
}

function holds(when: When, facts: FactMap): boolean {
  if ('all' in when) return when.all.every((child) => holds(child, facts));
  if ('any' in when) return when.any.some((child) => holds(child, facts));
  if ('not' in when) return !holds(when.not, facts);
  // every named fact is resolved here (checked by evaluateWhen before any leaf is read)
  const value = facts.get(when.fact) as FactValue;
  switch (when.op) {
    case 'eq':
      return value === when.value;
    case 'neq':
      return value !== when.value;
    case 'gt':
      return typeof value === 'number' && value > when.value;
    case 'gte':
      return typeof value === 'number' && value >= when.value;
    case 'lt':
      return typeof value === 'number' && value < when.value;
    case 'lte':
      return typeof value === 'number' && value <= when.value;
    case 'in':
      return when.value.includes(value);
    case 'truthy':
      return Boolean(value);
    case 'falsy':
      return !value;
  }
}

/**
 * Whether a condition holds for a caller's facts. Fail-closed: when ANY fact the condition names
 * is unresolved or absent, the result is false, before any `not` is applied.
 *
 * @param when - The condition (validated by `defineAI`)
 * @param facts - The caller's resolved facts
 * @returns True only when every named fact resolved and the condition holds
 */
export function evaluateWhen(when: When, facts: FactMap): boolean {
  for (const name of whenFacts(when)) {
    const value = facts.get(name);
    if (value === undefined || value === UNRESOLVED) return false;
  }
  return holds(when, facts);
}

/**
 * Whether a condition holds for a preset of facts (an `AIDefinition.personas` entry), through
 * {@link evaluateWhen}, the rule every caller is checked with. The answer is null when the
 * condition names a fact the preset does not set (a count, a cart): it depends on the caller,
 * and is never guessed.
 *
 * @param when - The condition (absent: everyone)
 * @param facts - The preset's facts, by name
 * @returns True or false when every named fact is set; null when one is not
 */
export function whenHoldsFor(
  when: When | undefined,
  facts: Readonly<Record<string, FactValue>>
): boolean | null {
  if (!when) return true;
  for (const name of whenFacts(when)) if (!Object.hasOwn(facts, name)) return null;
  return evaluateWhen(when, new Map(Object.entries(facts)));
}

/**
 * Whether a condition holds for some facts only (a persona's preset, `can:admin` false): as
 * {@link whenHoldsFor} when every named fact is set; else false when the set facts make it false
 * whatever the others' values (`all` with a false part, `any` with every part false, `not` of a
 * part that surely holds), null otherwise. `can:pro and cartCount > 0` is false for a preset
 * where `can:pro` is false, whatever the cart. Never guessed, and true only with every fact set:
 * a caller's unresolved fact makes the whole condition false (fail closed), so only a false
 * answer holds whatever the facts left out.
 *
 * @param when - The condition (absent: everyone)
 * @param facts - The facts known, by name
 * @returns True or false when the known facts settle it; null when an unset one could decide
 *
 * @example
 * ```typescript
 * whenSettledFor({ all: [{ fact: 'can:admin', op: 'truthy' }, { fact: 'orderCount', op: 'gt', value: 0 }] }, { 'can:admin': false });
 * // false: admins only, whatever the order count
 * ```
 */
export function whenSettledFor(
  when: When | undefined,
  facts: Readonly<Record<string, FactValue>>
): boolean | null {
  const holds = whenHoldsFor(when, facts);
  if (holds !== null) return holds;
  // why: holds is null only with a `when`
  return threeValued(when!, facts) === false ? false : null;
}

/** A condition in three-valued logic over the set facts: null where an unset fact could decide. */
function threeValued(when: When, facts: Readonly<Record<string, FactValue>>): boolean | null {
  if ('all' in when) {
    const parts = when.all.map((child) => threeValued(child, facts));
    return parts.includes(false) ? false : parts.includes(null) ? null : true;
  }
  if ('any' in when) {
    const parts = when.any.map((child) => threeValued(child, facts));
    return parts.includes(true) ? true : parts.includes(null) ? null : false;
  }
  if ('not' in when) {
    const part = threeValued(when.not, facts);
    return part === null ? null : !part;
  }
  return whenHoldsFor(when, facts);
}

const OP_SIGNS: Readonly<Record<Extract<When, { value: unknown }>['op'], string>> = {
  eq: '=',
  neq: '!=',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
  in: 'in',
};

/**
 * A condition as one line an admin reads (`can:pro and orderCount > 0`, `!can:signed-in`): the
 * facts and values as the code names them, so it is never translated.
 *
 * @param when - The condition
 * @returns Its formula
 */
export function describeWhen(when: When): string {
  const nested = (child: When) =>
    'all' in child || 'any' in child ? `(${describeWhen(child)})` : describeWhen(child);
  if ('all' in when) return when.all.map(nested).join(' and ');
  if ('any' in when) return when.any.map(nested).join(' or ');
  if ('not' in when) return `not ${nested(when.not)}`;
  if (!('value' in when)) return when.op === 'truthy' ? when.fact : `!${when.fact}`;
  return `${when.fact} ${OP_SIGNS[when.op]} ${JSON.stringify(when.value)}`;
}
