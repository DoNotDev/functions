// packages/functions/src/shared/ai/builtins/contact.ts

/**
 * @fileoverview The `contact` built-in: the hand-over to a person
 * @description Two channels, one name (`contact`, what `route` and every « nothing found »
 * result offer):
 *   - `mailto`: a browser capability. A button only: the visitor's press runs the host's handler
 *     (the widget's hand-over e-mail); typed text never opens their mail app, and agents never see it.
 *   - `form`: a write (summary, [Envoyer], idempotency key) of the visitor's e-mail and message (the typed
 *     message `route` picked it from, else asked), stored as a report then mailed to the app's recipient (`notify`: the framework's e-mail
 *     provider, sender, recipient).
 * The hand-over statistics are the turn log of this capability.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import type { When } from '@donotdev/core/server';

import { defineBrowserCapability, defineCapability } from '../capabilities/define.js';
import type { Capability } from '../capabilities/define.js';
import { CONTACT_CAPABILITY } from '../capabilities/route.js';
import { RECEIVED, ReceivedOutputSchema, REPORT_WRITE } from './common.js';
import { fileReport, ReportTextSchema } from './reportReply.js';
import type { ReportMail } from './reportReply.js';

/** The channel of `contact`, and who may use it. */
export type ContactOptions<P> =
  | { channel: 'mailto'; when?: When }
  | { channel: 'form'; notify: ReportMail<P>; when?: When };

/**
 * The `contact` built-in (see the file header).
 *
 * @param o - The channel (`mailto`, or `form` with the app's `notify`) and its `when`
 * @returns The capability
 */
export function contact<P = unknown>(o: ContactOptions<P>): Capability<P> {
  if (o.channel === 'mailto') return defineBrowserCapability({ name: CONTACT_CAPABILITY, when: o.when });
  const { notify } = o;
  return defineCapability({
    name: CONTACT_CAPABILITY,
    when: o.when,
    inputSchema: v.object({
      email: v.pipe(v.string(), v.trim(), v.email(), v.maxLength(320)),
      text: ReportTextSchema,
    }),
    outputSchema: ReceivedOutputSchema,
    annotations: REPORT_WRITE,
    fill: { text: 'message' },
    handler: async (input, ctx) => {
      await fileReport(ctx, notify, { kind: 'contact', email: input.email, text: input.text });
      return RECEIVED;
    },
  });
}
