// packages/functions/src/shared/ai/builtins/reportReply.ts

/**
 * @fileoverview Reports: filing one (contact form, problem, bug), and the mail helpers of replying
 * @description A report is stored first (the inbox keeps it whatever happens next), then mailed
 * through the framework's e-mail provider (`EmailProviderAdapter`, e.g. `createResendProvider`) to
 * the recipient the app names, fixed or resolved at send time: the framework never decides who that is.
 * Stored is filed: a failed mail is logged with the report id, the call still succeeds. The mail's words are text
 * keys (`capability.report.*`), every visitor value HTML-escaped, the visitor's address as
 * reply-to. Replying to a report is the admin function's `reportReply` (`shared/ai/admin`), which
 * mails through the same helpers.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { AI_LIMITS } from '@donotdev/core/server';

import type { EmailProviderAdapter } from '../../email/provider.js';
import { logger } from '../../logger.js';
import type { CapabilityContext } from '../capabilities/define.js';
import type { AIReport, AIReportInput } from '../capabilities/stores.js';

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

/**
 * The addresses of this send (fixed, or asked of the app now). Shared with the admin function's
 * `reportReply`.
 *
 * @param mail - The app's report mail
 * @param platform - The adapter's request context
 * @returns The sender and the recipient
 */
export async function resolveAddresses<P>(mail: ReportMail<P>, platform: P): Promise<ReportAddresses> {
  return typeof mail.addresses === 'function' ? mail.addresses(platform) : mail.addresses;
}

/** The report fields a mail lists, in order (each labelled `capability.report.field.<name>`). */
const MAIL_FIELDS = ['purchase', 'reason', 'items', 'text', 'email', 'page', 'appVersion', 'photos'] as const;

/** A report field as its mail shows it; null when the report has none. */
function mailValue<P>(ctx: CapabilityContext<P>, report: AIReport, field: (typeof MAIL_FIELDS)[number]): string | null {
  if (field === 'reason')
    return report.reason === null ? null : ctx.t(`capability.problem.input.reason.options.${report.reason}`);
  if (field === 'purchase') return report.purchaseTitle ?? report.purchase;
  // the files stay private: the mail names them, the console shows them
  if (field === 'photos') return report.photos.length === 0 ? null : report.photos.map((p) => p.filename).join('\n');
  return report[field];
}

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
    const value = mailValue(ctx, report, field);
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
  report: Pick<AIReportInput, 'kind' | 'text'> &
    Partial<Pick<AIReportInput, 'email' | 'purchase' | 'purchaseTitle' | 'items' | 'reason' | 'photos' | 'page' | 'appVersion'>>
): Promise<AIReport> {
  const stored = await ctx.stores.reports.create({
    kind: report.kind,
    contextId: ctx.contextId,
    sub: ctx.caller.sub,
    language: ctx.language,
    email: report.email ?? null,
    text: report.text,
    purchase: report.purchase ?? null,
    purchaseTitle: report.purchaseTitle ?? null,
    items: report.items ?? null,
    reason: report.reason ?? null,
    photos: report.photos ?? [],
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
