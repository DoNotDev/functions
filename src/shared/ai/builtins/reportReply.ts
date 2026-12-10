// packages/functions/src/shared/ai/builtins/reportReply.ts

/**
 * @fileoverview Reports: filing one (contact form, problem, bug) and the `reportReply` built-in
 * @description A report is stored first (the inbox keeps it whatever happens next), then mailed
 * through the framework's e-mail provider (`EmailProviderAdapter`, e.g. `createResendProvider`) to
 * the recipient the app names, fixed or resolved at send time: the framework never decides who that is.
 * Stored is filed: a failed mail is logged with the report id, the call still succeeds. The mail's words are text
 * keys (`capability.report.*`), every visitor value HTML-escaped, the visitor's address as
 * reply-to. `reportReply` mails an answer to the report's author and records it on the report; it
 * is gated by the app's `when` (its staff), there is no framework permission name.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { AI_LIMITS } from '@donotdev/core/server';
import type { When } from '@donotdev/core/server';

import type { EmailProviderAdapter } from '../../email/provider.js';
import { logger } from '../../logger.js';
import { defineCapability } from '../capabilities/define.js';
import type { Capability, CapabilityContext } from '../capabilities/define.js';
import type { AIReport, AIReportInput } from '../capabilities/stores.js';
import { fieldError } from './common.js';

/** The sender and the recipient of the mail of a new report. */
export interface ReportAddresses {
  from: string;
  to: string;
}

/**
 * Where new reports are mailed: the framework's e-mail provider, and the sender and recipient,
 * fixed or read at send time (the app's settings), so an edit applies to the next report.
 */
export interface ReportMail<P = unknown> {
  email: EmailProviderAdapter;
  addresses: ReportAddresses | ((platform: P) => Promise<ReportAddresses>);
}

/** The addresses of this send (fixed, or asked of the app now). */
async function resolveAddresses<P>(mail: ReportMail<P>, platform: P): Promise<ReportAddresses> {
  return typeof mail.addresses === 'function' ? mail.addresses(platform) : mail.addresses;
}

/** The report fields a mail lists, in order (each labelled `capability.report.field.<name>`). */
const MAIL_FIELDS = ['text', 'email', 'purchase', 'page', 'appVersion'] as const;

/**
 * Escapes a visitor's text for an HTML mail body (no framework helper exists: the e-mail route
 * renders app templates as given).
 *
 * @param text - Untrusted text
 * @returns HTML-safe text
 */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * The mail of a new report: subject `capability.report.subject` (the capability's title as
 * `{{title}}`), one paragraph per field the report has, escaped.
 */
function reportMail<P>(ctx: CapabilityContext<P>, report: AIReport): { subject: string; html: string } {
  const lines = MAIL_FIELDS.flatMap((field) => {
    const value = report[field];
    return value === null
      ? []
      : [`<p><strong>${escapeHtml(ctx.t(`capability.report.field.${field}`))}</strong><br>${escapeHtml(value).replace(/\n/g, '<br>')}</p>`];
  });
  return {
    subject: ctx.t('capability.report.subject', { title: ctx.t(`capability.${report.kind}.title`) }),
    html: lines.join('\n'),
  };
}

/** A report's text: trimmed, 1 to `AI_LIMITS.REPORT_TEXT_MAX` characters. */
export const ReportTextSchema = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1),
  v.maxLength(AI_LIMITS.REPORT_TEXT_MAX)
);

/**
 * Stores a report of the caller's context, then mails it. Once stored, the report is filed: a
 * failed send (addresses or provider) is logged with the report id and never fails the call (the
 * visitor's send worked; the inbox shows the report).
 *
 * @param ctx - The handler context (caller, context, language, stores, clock)
 * @param mail - The e-mail provider, sender, recipient (resolved now, with the platform)
 * @param report - What the built-in collected
 * @returns The stored report
 */
export async function fileReport<P>(
  ctx: CapabilityContext<P>,
  mail: ReportMail<P>,
  report: Pick<AIReportInput, 'kind' | 'text'> & Partial<Pick<AIReportInput, 'email' | 'purchase' | 'page' | 'appVersion'>>
): Promise<AIReport> {
  const stored = await ctx.stores.reports.create({
    kind: report.kind,
    contextId: ctx.contextId,
    sub: ctx.caller.sub,
    language: ctx.language,
    email: report.email ?? null,
    text: report.text,
    purchase: report.purchase ?? null,
    page: report.page ?? null,
    appVersion: report.appVersion ?? null,
    createdAt: ctx.now().toISOString(),
  });
  try {
    const addresses = await resolveAddresses(mail, ctx.platform);
    await mail.email.send({
      from: addresses.from,
      to: addresses.to,
      ...reportMail(ctx, stored),
      ...(stored.email ? { replyTo: stored.email } : {}),
    });
  } catch (error) {
    await logger.error('[ai] report filed, its mail failed', { reportId: stored.reportId, error });
  }
  return stored;
}

/** What `reportReply` needs from the app. */
export interface ReportReplyOptions<P> {
  /** Who may reply (the app's staff): required, there is no framework permission. */
  when: When;
  /**
   * The e-mail provider and the sender of replies (`addresses.from`, resolved at send time; the
   * recipient is the report's author, `addresses.to` is not used). A failed send fails the call,
   * nothing recorded.
   */
  mail: ReportMail<P>;
  /**
   * The address of a signed-in author whose report carries none (the app's accounts): a report
   * of a guest carries the address they typed.
   */
  address?: (sub: string, platform: P) => Promise<string | null>;
}

/**
 * The `reportReply` built-in: `{ reportId, text }` → the reply mailed to the author (subject
 * `capability.reportReply.subject`, the text escaped) and recorded. An author with no address:
 * `capability.reportReply.noAddress`, nothing sent.
 *
 * @param o - Its `when` (required), the mail provider and sender, the app's account address
 * @returns The capability
 */
export function reportReply<P = unknown>(o: ReportReplyOptions<P>): Capability<P> {
  return defineCapability({
    name: 'reportReply',
    when: o.when,
    inputSchema: v.object({
      reportId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
      text: ReportTextSchema,
    }),
    outputSchema: v.object({ replied: v.literal(true) }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    handler: async (input, ctx) => {
      const report = await ctx.stores.reports.get(input.reportId);
      if (!report) return fieldError('reportId', ctx.t('capability.reportReply.unknown'));
      const to =
        report.email ??
        (report.sub !== null && o.address ? await o.address(report.sub, ctx.platform) : null);
      if (!to) return fieldError('reportId', ctx.t('capability.reportReply.noAddress'));
      const addresses = await resolveAddresses(o.mail, ctx.platform);
      await o.mail.email.send({
        from: addresses.from,
        to,
        subject: ctx.t('capability.reportReply.subject'),
        html: `<p>${escapeHtml(input.text).replace(/\n/g, '<br>')}</p>`,
      });
      if (!(await ctx.stores.reports.reply(report.reportId, input.text, ctx.now().toISOString())))
        throw new Error(`reportReply: report ${report.reportId} vanished while replying`);
      return { resultType: 'complete', structuredContent: { replied: true as const } };
    },
  });
}
