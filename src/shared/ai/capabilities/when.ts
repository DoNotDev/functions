// packages/functions/src/shared/ai/capabilities/when.ts

/**
 * @fileoverview The `when` condition: validation at definition, fail-closed evaluation at run time
 * @description A `When` is the one condition of a capability (and of a welcome variant, typing,
 * an action). It is evaluated by the server only. It fails closed twice: `defineAI` refuses a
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
