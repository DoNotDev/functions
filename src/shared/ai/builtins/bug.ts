// packages/functions/src/shared/ai/builtins/bug.ts

/**
 * @fileoverview The `bug` built-in: reporting something broken in the site or the app
 * @description A write (summary, [Envoyer], idempotency key): the visitor's text (the typed
 * message `route` picked it from, else asked), with the page and the app version the client fills
 * (never asked), stored as a report then mailed to the app's recipient (`notify`: the framework's
 * e-mail provider, sender, recipient).
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { AI_LIMITS } from '@donotdev/core/server';
import type { When } from '@donotdev/core/server';

import { defineCapability } from '../capabilities/define.js';
import type { Capability } from '../capabilities/define.js';
import { RECEIVED, ReceivedOutputSchema, REPORT_WRITE } from './common.js';
import { fileReport, ReportTextSchema } from './reportReply.js';
import type { ReportMail } from './reportReply.js';

/** What `bug` needs from the app. */
export interface BugOptions<P> {
  notify: ReportMail<P>;
  when?: When;
}

/**
 * The `bug` built-in (see the file header).
 *
 * @param o - The app's `notify` and `when`
 * @returns The capability
 */
export function bug<P = unknown>(o: BugOptions<P>): Capability<P> {
  return defineCapability({
    framework: true,
    name: 'bug',
    when: o.when,
    inputSchema: v.object({
      text: ReportTextSchema,
      page: v.pipe(v.string(), v.minLength(1), v.maxLength(AI_LIMITS.PAGE_MAX)),
      appVersion: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(64))),
    }),
    outputSchema: ReceivedOutputSchema,
    annotations: REPORT_WRITE,
    fill: { text: 'message', page: 'page', appVersion: 'appVersion' },
    handler: async (input, ctx) => {
      await fileReport(ctx, o.notify, {
        kind: 'bug',
        text: input.text,
        page: input.page,
        appVersion: input.appVersion ?? null,
      });
      return RECEIVED;
    },
  });
}
