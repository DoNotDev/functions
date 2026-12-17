// packages/functions/src/shared/ai/builtins/problem.ts

/**
 * @fileoverview The `problem` built-in: reporting a problem with something bought from the app
 * @description A write (idempotency key) about one purchase, asked in the chat as one form (`form`),
 * in the order of a claim: the purchase, why (`reason`: one of the app's `reasons`,
 * `PROBLEM_REASONS` by default), which of its items (a reason with `items`), photos when the app
 * takes them (`photos`: signed-in callers, MCP files extension, `files.ts`; asked for a reason with
 * `photos`), then the visitor's words (the typed message `route` picked it from, else theirs to
 * add; required by a reason with `text` only). Stored as a report (no words: the reason's title is
 * its text) with the purchase's and the items' titles as they read then, then mailed to the app's recipient.
 * The purchase is never typed free: the caller's choices are in their card (`asks`), an agent is
 * asked with `input_required` (MCP multi-round-trip), and the answer is checked on every call.
 * Two ways, decided by the caller:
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

import { AI_LINKS_MARKER, AI_PROBLEM_PHOTOS, AI_REQUIRED_WHEN_MARKER, AI_STORAGE, AI_WHEN_MARKER } from '@donotdev/core/server';
import type { CapabilityCaller, CapabilityResult, When } from '@donotdev/core/server';

import { defineCapability, NAME_PATTERN } from '../capabilities/define.js';
import { aiFile } from '../capabilities/files.js';
import type { Capability, CapabilityAsks, CapabilityContext } from '../capabilities/define.js';
import { fieldError, RECEIVED, ReceivedOutputSchema, REPORT_WRITE } from './common.js';
import { fileReport, ReportTextSchema } from './reportReply.js';
import type { ReportMail } from './reportReply.js';

/** One purchase the caller may report on: the id the app knows it by, and its title. */
export interface ProblemChoice {
  value: string;
  title: string;
  /** What tells it from the others, in the caller's language (its date, its amount): the chat shows it after the title, the report keeps the title alone. */
  detail?: string;
  /** What it holds (order lines), for the reasons about an item; absent, the items are not asked. */
  items?: readonly { value: string; title: string }[];
  /** Where its parcels are, in the caller's language (« Track the parcel · carrier number »): reminded under a reason with `tracking`. */
  tracking?: readonly { title: string; url: string }[];
}

/** What the chat asks after a reason. */
export interface ProblemReason {
  /** It is about items of the purchase, not the whole of it: the chat asks which. */
  items?: boolean;
  /** A photo can show it: the chat offers to add some (with the `photos` option). */
  photos?: boolean;
  /** It says nothing by itself: the visitor's words are required (a report without them is refused). */
  text?: boolean;
  /** The parcel's tracking may answer it: the chat reminds its links; the report is sent all the same. */
  tracking?: boolean;
}

/**
 * The reasons the framework proposes, in the order they are asked (the standard claim reasons).
 * An app picks, overrides and adds to them through `ProblemOptions.reasons`.
 */
export const PROBLEM_REASONS = {
  delivery: { tracking: true },
  missing: { items: true, photos: true },
  damaged: { items: true, photos: true },
  wrongItem: { items: true, photos: true },
  return: { items: true, photos: true },
  other: { photos: true, text: true },
} as const satisfies Readonly<Record<string, ProblemReason>>;

/** Most items one report names. */
const ITEMS_MAX = 100;

/** What `problem` needs from the app. */
export interface ProblemOptions<P> {
  /** The caller's own purchases (orders or order lines), newest first; `language` is the request's, for their `detail`. */
  purchases: (caller: CapabilityCaller, platform: P, language: string) => Promise<readonly ProblemChoice[]>;
  /** A guest's order: its purchase id when the number and the e-mail match one, else null. */
  findGuestOrder?: (orderNumber: string, email: string, platform: P) => Promise<string | null>;
  /** The app's named format of an order number (`AIDefinition.formats`); required with `findGuestOrder`. */
  orderNumberFormat?: string;
  /**
   * The reasons offered, by name, in the order they are asked; absent, `PROBLEM_REASONS`. Pick,
   * override and add by building the map from it:
   * `{ delivery: PROBLEM_REASONS.delivery, damaged: { photos: true }, allergy: { items: true } }`.
   * Each is titled by `capability.problem.input.reason.options.<name>`: the framework has the text
   * of its own, the app's `messages` give (or override) the others.
   */
  reasons?: Readonly<Record<string, ProblemReason>>;
  /**
   * Signed-in callers may add photos (`AI_PROBLEM_PHOTOS`: types, size, count), uploaded to the
   * private bucket under `ai_reports/` (the report entity's private `photos` field: admins read
   * them). Not with `findGuestOrder`: a guest sends no file.
   */
  photos?: true;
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

/** A purchase as the caller picks it: its title and what tells it from the others. */
function pickable({ value, title, detail }: ProblemChoice) {
  return { const: value, title: detail ? `${title} · ${detail}` : title };
}

/** The names of the reasons that ask for `what`. */
function reasonsAsking(reasons: Readonly<Record<string, ProblemReason>>, what: keyof ProblemReason): string[] {
  return Object.keys(reasons).filter((name) => reasons[name]![what]);
}

/** The visitor's words: theirs to add, required by the reasons that say nothing without them. */
function textAsks(reasons: Readonly<Record<string, ProblemReason>>) {
  return { text: { [AI_REQUIRED_WHEN_MARKER]: { reason: reasonsAsking(reasons, 'text') } } };
}

/**
 * A signed-in caller's questions: their purchases, the tracking of the one chosen under a reason it
 * may answer, then, for a reason about items, the purchase's items. No purchase: nothing more is
 * asked, the call answers `capability.problem.none`.
 */
function purchaseAsks(
  choices: readonly ProblemChoice[],
  reasons: Readonly<Record<string, ProblemReason>>
): CapabilityAsks {
  if (choices.length === 0) return { properties: {}, required: [] };
  const items = choices.flatMap((choice) =>
    (choice.items ?? []).map((item) => ({
      const: item.value,
      title: item.title,
      [AI_WHEN_MARKER]: { purchase: [choice.value] },
    }))
  );
  const links = choices.flatMap((choice) =>
    (choice.tracking ?? []).map((link) => ({
      ...link,
      [AI_WHEN_MARKER]: { purchase: [choice.value], reason: reasonsAsking(reasons, 'tracking') },
    }))
  );
  return {
    properties: {
      purchase: {
        oneOf: choices.map(pickable),
      },
      ...(links.length > 0 ? { reason: { [AI_LINKS_MARKER]: links } } : {}),
      ...(items.length > 0 ? { items: { items: { anyOf: items }, [AI_WHEN_MARKER]: { reason: reasonsAsking(reasons, 'items') } } } : {}),
      photos: { [AI_WHEN_MARKER]: { reason: reasonsAsking(reasons, 'photos') } },
      ...textAsks(reasons),
    },
    required: ['purchase', ...(items.length > 0 ? ['items'] : [])],
  };
}

/**
 * The `problem` built-in (see the file header).
 *
 * @param o - The app's purchases, guest finder and format, reasons, photos, recipient, `when`
 * @returns The capability
 * @throws {Error} `findGuestOrder` without `orderNumberFormat`, or with `photos`; no reason, or one
 *   whose name is not a plain identifier
 */
export function problem<P = unknown>(o: ProblemOptions<P>): Capability<P> {
  const { findGuestOrder, orderNumberFormat } = o;
  const reasons: Readonly<Record<string, ProblemReason>> = o.reasons ?? PROBLEM_REASONS;
  const names = Object.keys(reasons);
  if (findGuestOrder && !orderNumberFormat)
    throw new Error('problem: findGuestOrder needs orderNumberFormat (an app named format)');
  if (findGuestOrder && o.photos)
    throw new Error('problem: photos are for signed-in callers, findGuestOrder serves guests: give one of them');
  if (names.length === 0) throw new Error('problem: reasons is empty');
  for (const name of names)
    if (!NAME_PATTERN.test(name)) throw new Error(`problem: reason "${name}" must match ${NAME_PATTERN}`);
  // the fields are in the order they are asked: what it is about, why, which items, the photos, the words
  const about = { purchase: v.optional(Id) };
  const why = {
    reason: v.picklist(names),
    items: v.optional(v.pipe(v.array(Id), v.maxLength(ITEMS_MAX))),
  };
  const words = { text: v.optional(ReportTextSchema) };
  const photos = v.optional(
    v.pipe(v.array(aiFile(AI_PROBLEM_PHOTOS)), v.maxLength(AI_PROBLEM_PHOTOS.maxFiles))
  );
  const guest = {
    orderNumber: v.optional(v.pipe(Id, v.metadata({ format: orderNumberFormat ?? '' }))),
    email: v.optional(v.pipe(v.string(), v.trim(), v.email(), v.maxLength(320))),
  };
  const inputSchema = v.object({ ...about, ...guest, ...why, photos, ...words });
  return defineCapability({
    framework: true,
    name: 'problem',
    when: o.when,
    // why: the guest fields exist only with a guest finder, the photos only when the app takes
    // them (the cast keeps one handler type)
    inputSchema: (findGuestOrder
      ? v.object({ ...about, ...guest, ...why, ...words })
      : o.photos
        ? v.object({ ...about, ...why, photos, ...words })
        : v.object({ ...about, ...why, ...words })) as unknown as typeof inputSchema,
    ...(o.photos ? { files: AI_STORAGE.REPORTS } : {}),
    outputSchema: ReceivedOutputSchema,
    annotations: REPORT_WRITE,
    fill: { text: 'message' },
    form: true,
    asks: async (caller, platform, language) => {
      if (caller.sub === null && findGuestOrder) return { properties: textAsks(reasons), required: ['orderNumber', 'email'] };
      return purchaseAsks(await o.purchases(caller, platform, language), reasons);
    },
    handler: async (input, ctx) => {
      const title = (field: string) => ctx.t(`capability.problem.input.${field}.title`);
      if (input.text === undefined && reasons[input.reason]!.text)
        return fieldError('text', ctx.t('capability.problem.textRequired'));
      const text = input.text ?? ctx.t(`capability.problem.input.reason.options.${input.reason}`);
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
            reason: input.reason,
            text,
            purchase,
            purchaseTitle: input.orderNumber,
            email: input.email,
          });
        return RECEIVED;
      }
      const choices = await o.purchases(ctx.caller, ctx.platform, ctx.language);
      if (choices.length === 0)
        return { resultType: 'complete', isError: true, issues: [{ message: ctx.t('capability.problem.none') }] };
      if (input.purchase === undefined)
        return ask(ctx, 'purchase', {
          purchase: {
            type: 'string',
            title: title('purchase'),
            oneOf: choices.map(pickable),
          },
        });
      // ownership: the answer must be one of THIS caller's purchases, whatever the client sent
      const chosen = choices.find((c) => c.value === input.purchase);
      if (!chosen) return fieldError('purchase', ctx.t('capability.problem.unknown'));
      const items = (input.items ?? []).map((id) => chosen.items?.find((item) => item.value === id)?.title);
      if (items.includes(undefined)) return fieldError('items', ctx.t('capability.problem.unknownItem'));
      await fileReport(ctx, o.notify, {
        kind: 'problem',
        reason: input.reason,
        text,
        purchase: chosen.value,
        purchaseTitle: chosen.title,
        items: items.length > 0 ? items.join('\n') : null,
        photos: input.photos ?? [],
      });
      return RECEIVED;
    },
  });
}
