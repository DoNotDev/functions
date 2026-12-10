// packages/functions/src/shared/ai/builtins/orders.ts

/**
 * @fileoverview The `orders` built-in: the caller's orders as cards
 * @description The app's `lookup` reads the caller's own orders (ownership is the app's: by
 * `caller.sub`, or row-level security); the cards come back as `cards` of the app's `card` kind,
 * drawn by its renderer. No input, read-only, no Jev or model call (cheap rate limit).
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import type { Caller, When } from '@donotdev/core/server';

import { defineCapability } from '../capabilities/define.js';
import type { Capability } from '../capabilities/define.js';
import { READ_ONLY } from './common.js';

/** What `orders` needs from the app. */
export interface OrdersOptions<P> {
  /** The caller's own orders, each the card data of one order. */
  lookup: (caller: Caller, platform: P) => Promise<readonly Readonly<Record<string, unknown>>[]>;
  /** The card kind the app's renderer draws. */
  card: string;
  when?: When;
}

/**
 * The `orders` built-in (see the file header).
 *
 * @param o - The app's lookup, card kind, `when`
 * @returns The capability
 */
export function orders<P = unknown>(o: OrdersOptions<P>): Capability<P> {
  return defineCapability({
    name: 'orders',
    when: o.when,
    inputSchema: v.object({}),
    outputSchema: v.object({
      cards: v.object({ kind: v.string(), items: v.array(v.record(v.string(), v.unknown())) }),
    }),
    annotations: READ_ONLY,
    handler: async (_input, ctx) => ({
      resultType: 'complete',
      structuredContent: { cards: { kind: o.card, items: [...(await o.lookup(ctx.caller, ctx.platform))] } },
    }),
  });
}
