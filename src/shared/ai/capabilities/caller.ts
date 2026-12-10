// packages/functions/src/shared/ai/capabilities/caller.ts

/**
 * @fileoverview The facts the server resolves for one caller
 * @description The capabilities are not linked to the framework's auth system: the app says who
 * calls (`sub`, `act`) and what they may do (its `can()`), the framework only evaluates `when`
 * over those facts. A `can:<p>` fact is the app's `can(p)`; an agent gets its user's answer.
 * Facts are resolved lazily (only those a condition or fill names), once per call; a resolver
 * that throws or returns the wrong type yields `UNRESOLVED`, which denies.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import type { Caller, CallerIdentity, FactValue } from '@donotdev/core/server';

import { logger } from '../../logger.js';
import type { AIRegistry } from './define.js';
import { UNRESOLVED } from './when.js';
import type { FactMap } from './when.js';

/** Lazily resolved facts of one caller for one call. */
export interface FactResolver {
  /** Resolves the named facts (each at most once per call) and returns every fact resolved so far. */
  resolve(names: Iterable<string>): Promise<FactMap>;
  /** The caller with the facts resolved so far (unresolved ones absent). */
  caller(): Caller;
}

/**
 * The fact resolver of one call: `can:<p>` from the app's `can()`, the app's facts from their
 * resolvers. A throwing resolver, a value of the wrong type or an undeclared name gives
 * `UNRESOLVED`.
 *
 * @param ai - The AI registry
 * @param identity - The caller, as the adapter (or the app's `resolveCaller`) gave it
 * @param platform - The adapter's request context, passed to the app's resolvers
 * @returns The resolver
 */
export function createFactResolver<P>(
  ai: AIRegistry<P>,
  identity: CallerIdentity,
  platform: P
): FactResolver {
  const resolved = new Map<string, FactValue | typeof UNRESOLVED>();
  const pending = new Map<string, Promise<void>>();
  const declarations = ai.definition.facts ?? {};

  const settle = async (name: string, read: () => Promise<FactValue>, type: string) => {
    try {
      const value = await read();
      resolved.set(name, value === null || typeof value === type ? value : UNRESOLVED);
    } catch (error) {
      await logger.error(`[ai] fact "${name}" failed to resolve`, { error });
      resolved.set(name, UNRESOLVED);
    }
  };

  const resolveOne = async (name: string): Promise<void> => {
    if (name.startsWith('can:')) {
      const permission = name.slice(4);
      if (!ai.permissions.includes(permission)) return void resolved.set(name, UNRESOLVED);
      return settle(name, () => ai.definition.can(permission, identity, platform), 'boolean');
    }
    const declaration = declarations[name];
    if (!declaration) return void resolved.set(name, UNRESOLVED);
    return settle(name, () => declaration.resolve(identity, platform), declaration.type);
  };

  return {
    async resolve(names) {
      const waits: Promise<void>[] = [];
      for (const name of names) {
        if (resolved.has(name)) continue;
        let wait = pending.get(name);
        if (!wait) {
          wait = resolveOne(name);
          pending.set(name, wait);
        }
        waits.push(wait);
      }
      await Promise.all(waits);
      return resolved;
    },
    caller() {
      const facts: Record<string, FactValue> = {};
      for (const [name, value] of resolved) if (value !== UNRESOLVED) facts[name] = value;
      return { ...identity, facts };
    },
  };
}
