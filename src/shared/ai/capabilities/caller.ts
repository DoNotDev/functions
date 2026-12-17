// packages/functions/src/shared/ai/capabilities/caller.ts

/**
 * @fileoverview The facts the server resolves for one caller
 * @description The capabilities are not linked to the framework's auth system: the app says who
 * calls (`sub`, `act`) and what they may do (its `can()`), the framework only evaluates `when`
 * over those facts. A `can:<p>` fact is the app's `can(p)`; an agent gets its user's answer.
 * Facts are resolved lazily (only those a condition or fill names), once per call; a resolver
 * that throws or returns the wrong type yields `UNRESOLVED`, which denies. In the admin's test
 * mode a persona's preset facts stand for the caller's (`createPersonaResolver`), the identity
 * staying the tester's. Whether a person or an agent calls is `byAgent`.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import type { CapabilityCaller, CallerIdentity, FactValue } from '@donotdev/core/server';

import { logger } from '../../logger.js';
import type { AIChannel, AIPersona, AIRegistry } from './define.js';
import { UNRESOLVED } from './when.js';
import type { FactMap } from './when.js';

/** Lazily resolved facts of one caller for one call. */
export interface FactResolver {
  /** Resolves the named facts (each at most once per call) and returns every fact resolved so far. */
  resolve(names: Iterable<string>): Promise<FactMap>;
  /** The caller with the facts resolved so far (unresolved ones absent). */
  caller(): CapabilityCaller;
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

/**
 * Whether an agent makes the call: it came through MCP, or it carries an actor (`act`: an agent
 * acting for its user, whatever the channel). What only a person may do (settle an approval task,
 * lower an approval mode, use the test mode) is refused then. A person's own OpenAPI client (their
 * own session token, no `act`) is the person.
 *
 * @param channel - The entry the call came through
 * @param identity - The caller
 * @returns True for an agent
 */
export function byAgent(channel: AIChannel, identity: CallerIdentity): boolean {
  return channel === 'mcp' || identity.act !== undefined;
}

/**
 * The fact resolver of a test call made as a persona: the persona's preset facts stand for the
 * caller's (each `when`, fact fill and held permission reads them); a fact the persona leaves
 * unset is `UNRESOLVED`, so a condition naming it is false (fail-closed, as everywhere). The
 * identity stays the tester's: no call ever reads another account's data.
 *
 * @param identity - The tester
 * @param persona - The persona (`AIDefinition.personas`, its facts checked by `defineAI`)
 * @returns The resolver
 */
export function createPersonaResolver(identity: CallerIdentity, persona: AIPersona): FactResolver {
  const resolved = new Map<string, FactValue | typeof UNRESOLVED>();
  return {
    async resolve(names) {
      for (const name of names) {
        const value = Object.hasOwn(persona.facts, name) ? persona.facts[name] : undefined;
        resolved.set(name, value === undefined ? UNRESOLVED : value);
      }
      return resolved;
    },
    caller() {
      const facts: Record<string, FactValue> = {};
      for (const [name, value] of resolved) if (value !== UNRESOLVED) facts[name] = value;
      return { ...identity, facts };
    },
  };
}
