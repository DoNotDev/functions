// packages/functions/src/shared/ai/builtins/problem.ts

/**
 * @fileoverview The `problem` built-in: reporting a problem with something bought from the app
 * @description A write (summary, [Envoyer], idempotency key) of the visitor's text about one
 * purchase (the typed message `route` picked it from, else asked), stored as a report then mailed to the app's recipient. The purchase is never typed
 * free: the server asks for it with `input_required` (MCP multi-round-trip; agents get the same
 * flow), and checks the answer again on the next call. Two ways, decided by the caller:
 *   - signed in: the choices are the app's `purchases` of THIS caller only; an answer that is not
 *     one of them is refused (a hostile client cannot report on someone else's order). No
 *     purchase: `capability.problem.none`.
 *   - guest, when the app gives `findGuestOrder`: an order number in the app's named format
 *     (`orderNumberFormat`, checked on the server) and the purchase e-mail. The answer is the same
 *     whether they matched an order or not (no order or e-mail enumeration); only a match is filed.
 *     Without `findGuestOrder`, a guest is treated like a caller with no purchase.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import type { Caller, CapabilityResult, When } from '@donotdev/core/server';

import { defineCapability } from '../capabilities/define.js';
import type { Capability, CapabilityContext } from '../capabilities/define.js';
import { fieldError, RECEIVED, ReceivedOutputSchema, REPORT_WRITE } from './common.js';
import { fileReport, ReportTextSchema } from './reportReply.js';
import type { ReportMail } from './reportReply.js';

/** One purchase the caller may report on: the id the app knows it by, and its title. */
export interface ProblemChoice {
  value: string;
  title: string;
}

/** What `problem` needs from the app. */
export interface ProblemOptions<P> {
  /** The caller's own purchases (orders or order lines), newest first. */
  purchases: (caller: Caller, platform: P) => Promise<readonly ProblemChoice[]>;
  /** A guest's order: its purchase id when the number and the e-mail match one, else null. */
  findGuestOrder?: (orderNumber: string, email: string, platform: P) => Promise<string | null>;
  /** The app's named format of an order number (`AIDefinition.formats`); required with `findGuestOrder`. */
  orderNumberFormat?: string;
  notify: ReportMail<P>;
  when?: When;
}

const Id = v.pipe(v.string(), v.minLength(1), v.maxLength(200));

/** The `input_required` request of one field set, its words from `capability.problem.*`. */
function ask<P>(
  ctx: CapabilityContext<P>,
  request: 'purchase' | 'guest',
  properties: Record<string, Record<string, unknown>>
): CapabilityResult<never> {
  return {
    resultType: 'input_required',
    inputRequests: {
      [request]: {
        method: 'elicitation/create',
        params: {
          mode: 'form',
          message: ctx.t(`capability.problem.ask.${request}`),
          requestedSchema: { type: 'object', properties, required: Object.keys(properties) },
        },
      },
    },
  };
}

/**
 * The `problem` built-in (see the file header).
 *
 * @param o - The app's purchases, guest finder and format, recipient, `when`
 * @returns The capability
 * @throws {Error} `findGuestOrder` without `orderNumberFormat`
 */
export function problem<P = unknown>(o: ProblemOptions<P>): Capability<P> {
  const { findGuestOrder, orderNumberFormat } = o;
  if (findGuestOrder && !orderNumberFormat)
    throw new Error('problem: findGuestOrder needs orderNumberFormat (an app named format)');
  const base = { text: ReportTextSchema, purchase: v.optional(Id) };
  const inputSchema = v.object({
    ...base,
    orderNumber: v.optional(v.pipe(Id, v.metadata({ format: orderNumberFormat ?? '' }))),
    email: v.optional(v.pipe(v.string(), v.trim(), v.email(), v.maxLength(320))),
  });
  return defineCapability({
    name: 'problem',
    when: o.when,
    // why: the guest fields exist only with a guest finder (the cast keeps one handler type)
    inputSchema: findGuestOrder ? inputSchema : (v.object(base) as unknown as typeof inputSchema),
    outputSchema: ReceivedOutputSchema,
    annotations: REPORT_WRITE,
    fill: { text: 'message' },
    handler: async (input, ctx) => {
      const title = (field: string) => ctx.t(`capability.problem.input.${field}.title`);
      if (ctx.caller.sub === null && findGuestOrder) {
        if (input.orderNumber === undefined || input.email === undefined)
          return ask(ctx, 'guest', {
            orderNumber: { type: 'string', format: orderNumberFormat, title: title('orderNumber') },
            email: { type: 'string', format: 'email', title: title('email') },
          });
        const purchase = await findGuestOrder(input.orderNumber, input.email, ctx.platform);
        // same answer matched or not: only a match is filed
        if (purchase !== null)
          await fileReport(ctx, o.notify, {
            kind: 'problem',
            text: input.text,
            purchase,
            email: input.email,
          });
        return RECEIVED;
      }
      const choices = await o.purchases(ctx.caller, ctx.platform);
      if (choices.length === 0)
        return { resultType: 'complete', isError: true, issues: [{ message: ctx.t('capability.problem.none') }] };
      if (input.purchase === undefined)
        return ask(ctx, 'purchase', {
          purchase: {
            type: 'string',
            title: title('purchase'),
            oneOf: choices.map((c) => ({ const: c.value, title: c.title })),
          },
        });
      // ownership: the answer must be one of THIS caller's purchases, whatever the client sent
      if (!choices.some((c) => c.value === input.purchase))
        return fieldError('purchase', ctx.t('capability.problem.unknown'));
      await fileReport(ctx, o.notify, { kind: 'problem', text: input.text, purchase: input.purchase });
      return RECEIVED;
    },
  });
}
