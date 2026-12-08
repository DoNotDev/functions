// packages/functions/src/shared/ai/chatPropose.ts

/**
 * @fileoverview Chatbot scored proposals (server)
 * @description The items of an app source that best fit what a visitor described: ONE Jev request
 * scores every item on `CHAT_PROPOSE.FIT_LEVELS` (plus, with the source's exclusion rule, a gate
 * "do the texts name something to avoid?" and a per-item "does this item contain it?"), then the
 * items at or above the cut are ranked and the best group is picked. Jev never writes text: the
 * cards come from the source. Runtime-agnostic: the Jev call and the key are injected; the
 * Supabase handler is `createChatProposeFunction`.
 *
 * @version 0.1.0
 * @since 0.3.3
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { CHAT_PROPOSE, CHAT_ROUTE } from '@donotdev/core/server';
import type {
  ChatProposeGroup,
  ChatProposeItem,
  ChatProposeRequest,
  ChatProposeResult,
  ChatProposeResultItem,
  ChatProposeSource,
  JevQuestion,
  JevRequest,
  JevResponse,
} from '@donotdev/core/server';

import type { ChatRouteJev } from './chatRoute.js';

const text = (max: number) =>
  v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(max));

const integer = (min: number, max: number) =>
  v.pipe(v.number(), v.integer(), v.minValue(min), v.maxValue(max));

/**
 * Body of the proposals function (`ChatProposeRequest`): limits from `CHAT_PROPOSE`, each text at
 * most `CHAT_ROUTE.TEXT_MAX` (the framework's typed-text limit).
 */
export const ChatProposeRequestSchema = v.object({
  source: text(CHAT_PROPOSE.SOURCE_MAX),
  texts: v.pipe(
    v.array(text(CHAT_ROUTE.TEXT_MAX)),
    v.minLength(1),
    v.maxLength(CHAT_PROPOSE.TEXTS_MAX)
  ),
  cut: integer(0, CHAT_PROPOSE.CUT_MAX),
  max: integer(1, CHAT_PROPOSE.ITEMS_MAX),
  language: text(CHAT_PROPOSE.LANGUAGE_MAX),
});

/**
 * A request over this many characters is sent with Jev's long-context header (262k tokens
 * instead of 64k): 200 000 characters is about 50k tokens at 4 characters per token, a margin
 * under the default since item texts (ingredient lists, many short words) tokenise denser than prose.
 */
export const CHAT_PROPOSE_LONG_CONTEXT_CHARS = 200_000;

/** Id of the fit question of the item at `index` (ids stay opaque to Jev). */
export const chatProposeFitId = (index: number) => `fit_${index}`;
/** Id of the exclusion question of the item at `index`. */
export const chatProposeExcludeId = (index: number) => `exclude_${index}`;
/** Id of the exclusion gate: do the texts name something to avoid at all. */
export const CHAT_PROPOSE_GATE_ID = 'exclude_named';

/** The refusal a source throws from `items` to refuse the caller (HTTP 403 `{ error: code }`). */
export class ChatProposeRefusedError extends Error {
  /** Refusal code, safe to show (the client translates it). */
  readonly code: string;

  constructor(code: string) {
    super(code);
    if (code.length === 0)
      throw new Error('ChatProposeRefusedError needs a code');
    this.name = 'ChatProposeRefusedError';
    this.code = code;
  }
}

/** The Jev request and the items its question indexes map back to. */
export interface ChatProposeJevRequest {
  request: JevRequest;
  /** Question index → item (`fit_<n>`, `exclude_<n>`). */
  items: readonly ChatProposeItem[];
}

/**
 * The Jev state: the visitor's texts under the source's subject, verbatim. One text as is; two:
 * the first description and the latest message, which wins where they differ.
 *
 * @param subject - `ChatProposeSource.subject`
 * @param texts - 1 or 2 texts (validated)
 * @returns Jev state
 */
export function buildChatProposeState(
  subject: string,
  texts: readonly string[]
): Record<string, string> {
  const [first, latest] = texts;
  if (first === undefined) throw new Error('No text to score against');
  if (latest === undefined) return { [`${subject} (verbatim)`]: first };
  return {
    [`${subject}: first description (verbatim)`]: first,
    [`${subject}: latest message (verbatim), wins where it differs from the first`]:
      latest,
  };
}

/**
 * ONE Jev request: per item a `score` question (the item's text, then the source's question) over
 * `CHAT_PROPOSE.FIT_LEVELS`. With the source's exclusion rule: one `noul` gate (do the texts name
 * what to avoid?) and, per item whose `exclusionText` is a string, a `noul` (does this item's field
 * contain it?). An item without it cannot be checked: it is dropped when the gate fires
 * ({@link rankChatProposeItems}), so it gets no question.
 *
 * @param model - Jev model (`AIAppConfig.jev.model`)
 * @param source - The app source
 * @param items - The source's items for this caller (unique ids)
 * @param texts - The visitor's texts (validated)
 * @returns The Jev request and its items
 * @throws {Error} Two items share an id
 */
export function buildChatProposeRequest(
  model: string,
  source: ChatProposeSource,
  items: readonly ChatProposeItem[],
  texts: readonly string[]
): ChatProposeJevRequest {
  const ids = new Set<string>();
  for (const item of items) {
    if (ids.has(item.id))
      throw new Error(`Proposal source returned item id "${item.id}" twice`);
    ids.add(item.id);
  }
  const questions: Record<string, JevQuestion> = {};
  const { exclusion } = source;
  if (exclusion) {
    questions[CHAT_PROPOSE_GATE_ID] = {
      type: 'noul',
      instructions: `Does the state name ${exclusion.avoid}?`,
      criteria: {
        true: `The state names ${exclusion.avoid}`,
        false: `The state names nothing of the kind: ${exclusion.avoid}`,
      },
    };
  }
  items.forEach((item, index) => {
    questions[chatProposeFitId(index)] = {
      type: 'score',
      instructions: `${item.text}\n\n${source.question}`,
      criteria: CHAT_PROPOSE.FIT_LEVELS,
    };
    if (exclusion && typeof item.exclusionText === 'string') {
      questions[chatProposeExcludeId(index)] = {
        type: 'noul',
        instructions: `${exclusion.field} of this item: ${item.exclusionText}\n\nDoes the state name ${exclusion.avoid} that this item's ${exclusion.field} contains?`,
        criteria: {
          true: `The state names ${exclusion.avoid}, and this item's ${exclusion.field} contains it or a close derivative`,
          false: `The state names nothing of the kind, or this item's ${exclusion.field} does not contain it`,
        },
      };
    }
  });
  return {
    request: {
      model,
      state: buildChatProposeState(source.subject, texts),
      questions,
    },
    items,
  };
}

/**
 * Whether the serialised request needs the long-context header
 * (over {@link CHAT_PROPOSE_LONG_CONTEXT_CHARS}).
 */
export const chatProposeNeedsLongContext = (request: JevRequest): boolean =>
  JSON.stringify(request).length > CHAT_PROPOSE_LONG_CONTEXT_CHARS;

function scoreOf(response: JevResponse, id: string): number {
  const answer = response.answers[id];
  if (!answer || answer.type !== 'score')
    throw new Error(`Jev answer ${id} is missing or not a score`);
  return answer.score;
}

function noulOf(response: JevResponse, id: string): number {
  const answer = response.answers[id];
  if (!answer || answer.type !== 'noul')
    throw new Error(`Jev answer ${id} is missing or not a noul`);
  return answer.noul;
}

/** An item with its fit score. */
export interface ChatProposeScored {
  item: ChatProposeItem;
  score: number;
}

const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The items at or above the cut that are not excluded, best first: score descending, then `rank`
 * (lower first, unranked last), then id. Excluded: exclusion answer at or above
 * `CHAT_PROPOSE.EXCLUDE_MIN`; an item without `exclusionText` when the gate is at or above it.
 *
 * @param built - The Jev request and its items
 * @param response - Validated Jev response
 * @param cut - Fit level an item must reach
 * @returns Eligible items, ranked (not cut to `max`)
 */
export function rankChatProposeItems(
  built: ChatProposeJevRequest,
  response: JevResponse,
  cut: number
): ChatProposeScored[] {
  const gated = Object.hasOwn(built.request.questions, CHAT_PROPOSE_GATE_ID);
  const named =
    gated && noulOf(response, CHAT_PROPOSE_GATE_ID) >= CHAT_PROPOSE.EXCLUDE_MIN;
  return built.items
    .map((item, index) => {
      const excludeId = chatProposeExcludeId(index);
      const excluded = Object.hasOwn(built.request.questions, excludeId)
        ? noulOf(response, excludeId) >= CHAT_PROPOSE.EXCLUDE_MIN
        : named;
      return {
        item,
        score: scoreOf(response, chatProposeFitId(index)),
        excluded,
      };
    })
    .filter((entry) => !entry.excluded && entry.score >= cut)
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.item.rank ?? Number.POSITIVE_INFINITY) -
          (b.item.rank ?? Number.POSITIVE_INFINITY) ||
        byId(a.item.id, b.item.id)
    )
    .map(({ item, score }) => ({ item, score }));
}

/**
 * The best group among the eligible items (all of them, not only the first `max`): the highest sum
 * of its best `max` scores; a tie goes to the group whose best item ranks first. Items without a
 * group are not counted.
 *
 * @param ranked - Eligible items, ranked ({@link rankChatProposeItems})
 * @param max - Scores summed per group
 * @returns The group, or null when no eligible item has one
 */
export function chatProposeGroup(
  ranked: readonly ChatProposeScored[],
  max: number
): ChatProposeGroup | null {
  const groups = new Map<
    string,
    { group: ChatProposeGroup; scores: number[] }
  >();
  for (const { item, score } of ranked) {
    if (!item.group) continue;
    const entry = groups.get(item.group.id);
    if (entry) entry.scores.push(score);
    else groups.set(item.group.id, { group: item.group, scores: [score] });
  }
  let best: ChatProposeGroup | null = null;
  let bestSum = Number.NEGATIVE_INFINITY;
  for (const { group, scores } of groups.values()) {
    // `ranked` is best first: a group's first `max` scores are its best.
    const sum = scores.slice(0, max).reduce((total, s) => total + s, 0);
    if (sum > bestSum) {
      best = group;
      bestSum = sum;
    }
  }
  return best;
}

/** The Jev client, its key and model, injected (same shape as the router's). */
export type ChatProposeJev = ChatRouteJev;

/**
 * Proposes items for one request: the source's items for the caller, one Jev call (long context
 * over {@link CHAT_PROPOSE_LONG_CONTEXT_CHARS}), ranking, cut to `max`, best group. No item: no call.
 *
 * @param jev - Jev client, key and model
 * @param source - The app source named by `request.source`
 * @param request - Validated proposals request
 * @param ctx - The caller: the signed-in user's id, null for a guest
 * @returns Items, group and the call's cost (null without a call)
 * @throws {ChatProposeRefusedError} The source refused the caller
 * @throws {JevError} The Jev call failed
 */
export async function proposeChatItems(
  jev: ChatProposeJev,
  source: ChatProposeSource,
  request: ChatProposeRequest,
  ctx: { userId: string | null }
): Promise<ChatProposeResult> {
  const items = await source.items({
    userId: ctx.userId,
    language: request.language,
  });
  if (items.length === 0) return { items: [], group: null, cost: null };
  const built = buildChatProposeRequest(
    jev.model,
    source,
    items,
    request.texts
  );
  const { response, cost } = await jev.call(built.request, {
    apiKey: jev.apiKey(),
    longContext: chatProposeNeedsLongContext(built.request),
  });
  const ranked = rankChatProposeItems(built, response, request.cut);
  const proposed: ChatProposeResultItem[] = ranked
    .slice(0, request.max)
    .map(({ item, score }) => ({ id: item.id, score, card: item.card }));
  return {
    items: proposed,
    group: chatProposeGroup(ranked, request.max),
    cost,
  };
}
