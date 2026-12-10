// packages/functions/src/shared/ai/builtins/common.ts

/**
 * @fileoverview What the built-in capabilities share: hints, the text output, the contact offer
 * @description Built-ins are framework capabilities with the same shape as an app's own
 * (`defineCapability`). Their visible words are text keys (`capability.<name>.*`), rendered on the
 * server in the request language through the text layers, so an app or the editor rewrites them
 * without code. A result that has nothing to give completes and offers `contact`; the server drops
 * that action when the app has no contact capability or the caller may not use it (one gate, in
 * `runCapability`).
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import type { CapabilityAnnotations, CapabilityResult } from '@donotdev/core/server';

import type { CapabilityContext } from '../capabilities/define.js';
import { CONTACT_CAPABILITY } from '../capabilities/route.js';

/** Hints of a built-in that only reads (no summary, no idempotency key). */
export const READ_ONLY: CapabilityAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** Hints of a built-in that files a report: a write (summary, [Envoyer], key) that destroys nothing. */
export const REPORT_WRITE: CapabilityAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

/** A stored time (ISO 8601 with offset), published as `format: date-time`. */
export const IsoDateTime = v.pipe(v.string(), v.isoTimestamp());

/** The output of a built-in that answers with a text (the chatbot shows it as the bot's message). */
export const TextOutputSchema = v.object({ text: v.string() });

/** The output of a built-in that files a report. */
export const ReceivedOutputSchema = v.object({ received: v.literal(true) });

/** The one answer of a filed report (contact, problem, bug): the same whatever happened behind it. */
export const RECEIVED: CapabilityResult<{ received: true }> = {
  resultType: 'complete',
  structuredContent: { received: true },
};

/**
 * A complete result with nothing to give: the text of `key` and the `contact` offer.
 *
 * @param ctx - The handler context (texts)
 * @param key - Text key of the reply (`capability.<name>.none`)
 * @returns The result
 */
export function offerContact<P>(
  ctx: CapabilityContext<P>,
  key: string
): CapabilityResult<{ text: string }> {
  return {
    resultType: 'complete',
    structuredContent: { text: ctx.t(key) },
    actions: [{ name: CONTACT_CAPABILITY }],
  };
}

/**
 * A business failure on one field: the chatbot reopens that field's step with the message.
 *
 * @param path - The input field
 * @param message - Caller-safe message (a rendered text)
 * @returns The result
 */
export function fieldError(path: string, message: string): CapabilityResult<never> {
  return { resultType: 'complete', isError: true, issues: [{ path, message }] };
}
