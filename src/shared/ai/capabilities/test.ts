// packages/functions/src/shared/ai/capabilities/test.ts

/**
 * @fileoverview The admin's test mode of the bot's own endpoints (`list`, `route`, a call)
 * @description A request may carry `test: { persona?, draft }` (`AITestMode`). {@link openTest}
 * grants it or refuses it before anything else runs: refused (403) to an agent (MCP, or a call
 * carrying `act`), when the app names no `testers`, and when the caller's OWN facts do not pass
 * `testers` (fail-closed: an unresolved fact denies); an unknown persona is a 400. Granted, the
 * request runs as usual with three changes: the persona's preset facts stand for the caller's in
 * every `when` and fact fill (`createPersonaResolver`; a fact it leaves unset is unresolved, so
 * denies), the identity staying the tester's (no call reads another account's data); the served
 * settings are the editor's draft when `draft` (`settingsFor`); a writing capability never runs
 * (no handler, task, mail or idempotency record: `runCapability` answers what it would have done).
 * Every rendered text key is recorded ({@link testTexts}) for the turn's debug line
 * (`AITestDebug`, in `_meta.debug`). Test turns are logged flagged (`AITurn.test`) and count on
 * the tester's rate limits like any call.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { ERROR_CODES } from '@donotdev/core/server';
import type { AITestDebug, AITestMode, CallerIdentity } from '@donotdev/core/server';

import { httpError } from '../../errorHandling.js';
import type { HttpError } from '../../errorHandling.js';
import { byAgent, createFactResolver, createPersonaResolver } from './caller.js';
import type { FactResolver } from './caller.js';
import type { AIChannel, AIPersona, AIRegistry } from './define.js';
import type { Texts } from './translate.js';
import { evaluateWhen, whenFacts } from './when.js';

/** The `test` field of a `list`, `route` or call body (`AITestMode`). */
export const AITestSchema = v.object({
  persona: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(64))),
  draft: v.boolean(),
});

/** A granted test request: its persona, its settings layer and the text keys it rendered. */
export interface TestRun {
  /** The persona whose facts stand for the caller's; null: the tester's own facts. */
  readonly persona: AIPersona | null;
  /** Served with the editor's draft settings (else the published ones). */
  readonly draft: boolean;
  /** Text keys rendered so far, in first-use order. */
  readonly texts: string[];
}

/**
 * Whether the caller may use test mode: a person (not an agent: MCP or `act`), in an app that
 * names `testers`, whose OWN facts pass them (fail-closed: an unresolved fact denies). What
 * {@link openTest} checks, and what `botCapabilities` reports (`canTest`).
 *
 * @param ai - The AI registry
 * @param identity - The caller
 * @param channel - The entry the request came through
 * @param platform - The adapter's request context
 * @returns True when the caller is a tester
 */
export async function isTester<P>(
  ai: AIRegistry<P>,
  identity: CallerIdentity,
  channel: AIChannel,
  platform: P
): Promise<boolean> {
  const { testers } = ai.definition;
  if (byAgent(channel, identity) || !testers) return false;
  const own = createFactResolver(ai, identity, platform);
  return evaluateWhen(testers, await own.resolve(whenFacts(testers)));
}

/**
 * Grants or refuses a request's test mode (see the file header). Checked before any other step.
 *
 * @param ai - The AI registry
 * @param test - The request's `test` field (parsed), or undefined outside test
 * @param identity - The caller
 * @param channel - The entry the request came through
 * @param platform - The adapter's request context (the `testers` facts are the caller's own)
 * @returns Null outside test; the run when granted; the error to answer when refused
 */
export async function openTest<P>(
  ai: AIRegistry<P>,
  test: AITestMode | undefined,
  identity: CallerIdentity,
  channel: AIChannel,
  platform: P
): Promise<TestRun | null | HttpError> {
  if (test === undefined) return null;
  if (!(await isTester(ai, identity, channel, platform)))
    return httpError(ERROR_CODES.PERMISSION_DENIED, 'Not allowed');
  let persona: AIPersona | null = null;
  if (test.persona !== undefined) {
    persona = (ai.definition.personas ?? []).find((p) => p.id === test.persona) ?? null;
    if (!persona) return httpError(ERROR_CODES.INVALID_ARGUMENT, 'Unknown persona');
  }
  return { persona, draft: test.draft, texts: [] };
}

/**
 * Whether {@link openTest} refused the request.
 *
 * @param opened - What `openTest` returned
 * @returns True for the error to answer
 */
export function testRefused(opened: TestRun | null | HttpError): opened is HttpError {
  return opened !== null && 'status' in opened;
}

/**
 * The fact resolver of a request: the persona's in test mode as a persona, else the caller's.
 *
 * @param ai - The AI registry
 * @param identity - The caller
 * @param platform - The adapter's request context
 * @param run - The granted test, or null
 * @returns The resolver
 */
export function requestFacts<P>(
  ai: AIRegistry<P>,
  identity: CallerIdentity,
  platform: P,
  run: TestRun | null
): FactResolver {
  return run?.persona ? createPersonaResolver(identity, run.persona) : createFactResolver(ai, identity, platform);
}

/**
 * The request's texts, every key rendered recorded on the test run (in first-use order); the
 * texts unchanged outside test.
 *
 * @param texts - The request's texts
 * @param run - The granted test, or null
 * @returns The texts
 */
export function testTexts(texts: Texts, run: TestRun | null): Texts {
  if (!run) return texts;
  const record = (key: string) => {
    if (!run.texts.includes(key)) run.texts.push(key);
  };
  return {
    language: texts.language,
    t(key, params) {
      record(key);
      return texts.t(key, params);
    },
    find(key, params) {
      const text = texts.find(key, params);
      if (text !== undefined) record(key);
      return text;
    },
  };
}

/**
 * The debug line of a test turn: the persona, the settings layer, the capabilities' gates, the
 * texts rendered, and what the endpoint adds (welcome, route, call).
 *
 * @param run - The granted test
 * @param capabilities - Each capability's gate for the request's facts (`capabilityGates`, run.ts)
 * @param extra - The endpoint's part
 * @returns The debug line
 */
export function testDebug(
  run: TestRun,
  capabilities: AITestDebug['capabilities'],
  extra: Pick<AITestDebug, 'welcome' | 'route' | 'call'> = {}
): AITestDebug {
  return {
    persona: run.persona?.id ?? null,
    settings: run.draft ? 'draft' : 'published',
    capabilities,
    texts: [...run.texts],
    ...extra,
  };
}
