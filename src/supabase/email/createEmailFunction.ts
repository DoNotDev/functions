/**
 * @fileoverview Email Send - Supabase Edge Function Factory
 * @description Wraps the shared email handler for Supabase Edge Functions.
 * Resolves Resend provider from env, adds auth context.
 *
 * @version 0.1.0
 * @since 0.1.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import type { EmailRouteConfig } from '@donotdev/core/server';
import { SendEmailRequestSchema } from '@donotdev/core/server';

import { emailRecipient } from './emailRecipient.js';
import { handleEmailRequest } from '../../shared/email/index.js';
import { createResendProvider } from '../../shared/email/resendProvider.js';
import { readEnv } from '../../shared/env.js';
import { createSupabaseHandler } from '../baseFunction.js';

const { templateId, to, data, locale } = SendEmailRequestSchema.entries;

/** What a client may send: the sender is the server's, so `from` and `replyTo` are refused. */
const emailBodySchema = v.strictObject({
  templateId,
  to: v.optional(to),
  data,
  locale,
});

/**
 * Create a Supabase Edge Function handler for sending emails.
 * Requires RESEND_API_KEY environment variable.
 *
 * The email goes to the caller's own verified address; an admin may name another one with `to`.
 * The sender and the reply-to come from `config`: a body with `from` or `replyTo` is refused.
 * To write to someone else for a user, call `handleEmailRequest` from a function of the app
 * that decides the recipient.
 *
 * @param config - Email route configuration (templates, defaultFrom, replyTo)
 * @returns `(req: Request) => Promise<Response>` handler
 *
 * @example
 * ```typescript
 * // supabase/functions/send-email/index.ts
 * import { createEmailFunction } from '@donotdev/functions/supabase';
 *
 * const handler = createEmailFunction({
 *   provider: 'resend',
 *   defaultFrom: 'Frabled <noreply@frabled.com>',
 *   templates: { 'order-confirmation': orderConfirmationTemplate },
 * });
 * Deno.serve(handler);
 * ```
 */
export function createEmailFunction(config: EmailRouteConfig) {
  return createSupabaseHandler(
    'send-email',
    emailBodySchema,
    async (body, ctx) => {
      const recipient = await emailRecipient(body.to, ctx);
      const apiKey = readEnv('RESEND_API_KEY');
      if (!apiKey) {
        return new Response(
          JSON.stringify({
            success: false,
            error: 'Email provider not configured',
          }),
          { status: 500, headers: { 'Content-Type': 'application/json' } }
        );
      }

      const provider = createResendProvider(apiKey);
      const result = await handleEmailRequest(
        { ...body, to: recipient },
        config,
        provider
      );

      return new Response(JSON.stringify(result), {
        status: result.success ? 200 : 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  );
}
