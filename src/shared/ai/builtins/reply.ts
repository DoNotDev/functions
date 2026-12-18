// packages/functions/src/shared/ai/builtins/reply.ts

/**
 * @fileoverview Text replies: greeting, goodbye, thanks, joke
 * @description The small talk a visitor types. Each is a read-only capability without input whose
 * whole answer is one text, `capability.<name>.reply`, rendered on the server in the visitor's
 * language (framework text, app `messages`, editor overrides). Jev routes typed text to them with
 * `capability.<name>.description`. Offered on `chat` only: a reply to typed words is nothing an
 * API client, an agent or a button calls. No Jev or model call: the cheap rate limit applies.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import type { When } from '@donotdev/core/server';

import { defineCapability } from '../capabilities/define.js';
import type { Capability } from '../capabilities/define.js';
import { READ_ONLY, TextOutputSchema } from './common.js';

/** Options of a text reply: who may get it (absent: everyone). */
export interface ReplyOptions {
  when?: When;
}

function textReply<P>(name: string, o: ReplyOptions): Capability<P> {
  return defineCapability({
    framework: true,
    name,
    offeredOn: ['chat'],
    when: o.when,
    inputSchema: v.object({}),
    outputSchema: TextOutputSchema,
    annotations: READ_ONLY,
    handler: async (_input, ctx) => ({
      resultType: 'complete',
      structuredContent: { text: ctx.t(`capability.${name}.reply`) },
    }),
  });
}

/**
 * The `greeting` built-in: answers a hello with `capability.greeting.reply`.
 *
 * @param o - Its `when`
 * @returns The capability
 */
export function greeting<P = unknown>(o: ReplyOptions = {}): Capability<P> {
  return textReply('greeting', o);
}

/**
 * The `goodbye` built-in: answers a goodbye with `capability.goodbye.reply`.
 *
 * @param o - Its `when`
 * @returns The capability
 */
export function goodbye<P = unknown>(o: ReplyOptions = {}): Capability<P> {
  return textReply('goodbye', o);
}

/**
 * The `thanks` built-in: answers thanks with `capability.thanks.reply`.
 *
 * @param o - Its `when`
 * @returns The capability
 */
export function thanks<P = unknown>(o: ReplyOptions = {}): Capability<P> {
  return textReply('thanks', o);
}

/**
 * The `joke` built-in: tells `capability.joke.reply`.
 *
 * @param o - Its `when`
 * @returns The capability
 */
export function joke<P = unknown>(o: ReplyOptions = {}): Capability<P> {
  return textReply('joke', o);
}
