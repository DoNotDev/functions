// packages/functions/src/shared/ai/builtins/history.ts

/**
 * @fileoverview The `history` built-in: the caller's own past conversations
 * @description Read-only: the contexts of the caller's account (`sub`), newest first, at most
 * `HISTORY_MAX`, each whole: every exchange in order (what the visitor said, what the bot
 * answered, the turn's number and the visitor's rating of it: History shows and changes them
 * through `rate` in that context). Never another account's: the store filters on the caller's `sub`. A guest has no
 * account, so no past conversation. The bot's settings may purge old turns (`retentionDays`).
 * The widget's own call (`widget`), offered on `button` only: never in MCP, `describe` or OpenAPI.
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
import { IsoDateTime, READ_ONLY } from './common.js';

/** Most conversations `history` lists. */
export const HISTORY_MAX = 50;

/**
 * The `history` built-in (see the file header).
 *
 * @param o - Its `when` (absent: everyone; a guest gets none)
 * @returns The capability
 */
export function history<P = unknown>(o: { when?: When } = {}): Capability<P> {
  return defineCapability({
    framework: true,
    name: 'history',
    widget: true,
    offeredOn: ['button'],
    when: o.when,
    inputSchema: v.object({}),
    outputSchema: v.object({
      conversations: v.array(
        v.object({
          contextId: v.pipe(v.string(), v.uuid()),
          startedAt: IsoDateTime,
          lastAt: IsoDateTime,
          messages: v.array(
            v.object({
              at: IsoDateTime,
              seq: v.pipe(v.number(), v.integer(), v.minValue(1)),
              text: v.nullable(v.string()),
              reply: v.nullable(v.string()),
              rating: v.nullable(v.picklist(CHAT_RATINGS)),
            })
          ),
        })
      ),
    }),
    annotations: READ_ONLY,
    handler: async (_input, ctx) => ({
      resultType: 'complete',
      structuredContent: {
        conversations:
          ctx.caller.sub === null
            ? []
            : (await ctx.stores.turns.history(ctx.caller.sub, HISTORY_MAX)).map((c) => ({
                ...c,
                messages: [...c.messages],
              })),
      },
    }),
  });
}
