// packages/functions/src/shared/ai/builtins/rate.ts

/**
 * @fileoverview The `rate` built-in: 👍 / 👎 on a bot answer
 * @description A write (`idempotentHint`: setting the same rating twice changes nothing more)
 * of `{ seq, value, contextId? }`: the rating of turn `seq` of the call's own context, or of
 * `contextId`, one of the caller's past conversations (History: a past context may have expired,
 * so it is checked by the account that logged the turn, never by the context's liveness). The
 * call's context is checked against the caller before any handler runs (`runCapability` step 2);
 * a guest has no past conversation; a seq that is not a turn of it (or not the caller's) is
 * refused. `value` absent clears the rating. Pressed by the widget, never routed (no description),
 * never in MCP, `describe` or OpenAPI (`offeredOn: ['button']`).
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { CHAT_RATINGS } from '@donotdev/core/server';
import type { When } from '@donotdev/core/server';

import { defineCapability } from '../capabilities/define.js';
import type { Capability } from '../capabilities/define.js';
import { fieldError } from './common.js';

/**
 * The `rate` built-in (see the file header).
 *
 * @param o - Its `when` (absent: everyone)
 * @returns The capability
 */
export function rate<P = unknown>(o: { when?: When } = {}): Capability<P> {
  return defineCapability({
    framework: true,
    name: 'rate',
    widget: true,
    offeredOn: ['button'],
    when: o.when,
    inputSchema: v.object({
      seq: v.pipe(v.number(), v.integer(), v.minValue(1)),
      value: v.optional(v.picklist(CHAT_RATINGS)),
      contextId: v.optional(v.pipe(v.string(), v.uuid())),
    }),
    outputSchema: v.object({ rated: v.literal(true) }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: async (input, ctx) => {
      const { contextId, seq } = input;
      const value = input.value ?? null;
      const sub = ctx.caller.sub;
      let rated: boolean;
      if (contextId === undefined || contextId === ctx.contextId)
        rated = await ctx.stores.turns.rate(ctx.contextId, seq, value);
      // a guest has no past conversation
      else if (sub === null) return fieldError('contextId', ctx.t('capability.rate.unknown'));
      else rated = await ctx.stores.turns.rate(contextId, seq, value, sub);
      if (!rated) return fieldError('seq', ctx.t('capability.rate.unknown'));
      return { resultType: 'complete', structuredContent: { rated: true as const } };
    },
  });
}
