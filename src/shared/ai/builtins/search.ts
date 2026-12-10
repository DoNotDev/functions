// packages/functions/src/shared/ai/builtins/search.ts

/**
 * @fileoverview The `search` built-in: Jev scores the app's items against what the visitor describes
 * @description A conversation (its `text` is filled from `history`): the store sends it every
 * message until [Annuler], each call carrying the capped history. The Jev state is the visitor's
 * first description (the first user message of the history) and the latest message, which wins
 * where they differ; history is model context only, it decides no permission. ONE Jev request
 * scores every item of the app's source on `SEARCH_FIT_LEVELS` (plus, with the source's exclusion
 * rule, a gate « do the texts name something to avoid? » and a per-item « does this item contain
 * it? »); the items at or above the cut are ranked, cut to `max`, and the best group is picked.
 * Jev never writes text: the cards come from the source and are rendered by the app's `card`
 * renderer, the group by its `group` renderer. No item (an empty source, or none at the cut): the
 * text `capability.search.empty`, with the app's `empty.actions` as buttons. The source decides
 * which items this caller may be offered. Read-only; priced like
 * `route` (a Jev call).
 *
 * NOT FINALIZED, DOES NOT SCALE (owner, 2026-12-10): every item the source returns goes to Jev in
 * one request, with no cap on the count. Fine for a catalogue of a few hundred items; a catalogue
 * of thousands overruns Jev's input, time and cost. Open design: the source shortlists from the
 * visitor's text (full-text, filters or embeddings) and Jev scores only that capped shortlist.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { AI_LIMITS } from '@donotdev/core/server';
import type { Caller, JevQuestion, JevRequest, JevResponse, When } from '@donotdev/core/server';

import { defineCapability } from '../capabilities/define.js';
import type { Capability } from '../capabilities/define.js';
import { ROUTE_LIMITS } from '../capabilities/limits.js';
import { READ_ONLY } from './common.js';

/** Fit scale Jev scores each item on, lowest first: an item's score is the index (0 to 4). */
export const SEARCH_FIT_LEVELS = [
  'Unsuitable',
  'Weak fit',
  'Acceptable',
  'Good fit',
  'Excellent fit',
] as const;

/** Defaults and bounds of `search`. */
export const SEARCH = {
  /** Fit level an item must reach by default: `Acceptable`. */
  CUT_DEFAULT: 2,
  /** Items shown by default. */
  MAX_DEFAULT: 3,
  /** Most items shown (the cards one message holds). */
  ITEMS_MAX: 10,
  /** An exclusion answer (Jev `noul`) at or above this drops the item. */
  EXCLUDE_MIN: 0.5,
  /**
   * A request over this many characters is sent with Jev's long-context header (262k tokens
   * instead of 64k): about 50k tokens at 4 characters per token, a margin under the default since
   * item texts (ingredient lists, many short words) tokenise denser than prose.
   */
  LONG_CONTEXT_CHARS: 200_000,
} as const;

/** The group an item belongs to (a brand): its card is shown before the items. */
export interface SearchGroup {
  id: string;
  label: string;
  card: Readonly<Record<string, unknown>>;
}

/** One item a source may propose (server side). */
export interface SearchItem {
  id: string;
  /** What Jev reads about the item. Never sent to the visitor. */
  text: string;
  /** What the item's card renderer receives. */
  card: Readonly<Record<string, unknown>>;
  group?: SearchGroup;
  /** Tie-break between equal scores, lower first; absent: after every ranked item. */
  rank?: number;
  /** The exclusion field of this item; null or absent: unknown, dropped when the gate fires. */
  exclusionText?: string | null;
}

/** The app's items for this caller, and how Jev reads them. */
export interface SearchSource {
  items: readonly SearchItem[];
  /** How Jev reads the visitor's texts, e.g. `'The professional describes their clients'`. */
  subject: string;
  /** The fit question, e.g. `'How well does this product fit the clients and needs described?'`. */
  question: string;
  /** Items dropped when the texts name something to avoid that they contain. */
  exclusion?: { avoid: string; field: string };
}

/** What `search` needs from the app. */
export interface SearchOptions<P> {
  /** The items this caller may be offered. */
  source: (caller: Caller, platform: P) => Promise<SearchSource>;
  /** The card kind the app's renderer draws (`cards.kind`). */
  card: string;
  /** Fit level an item must reach, 0 to 4. Default `SEARCH.CUT_DEFAULT`. */
  cut?: number;
  /** Most items shown, 1 to `SEARCH.ITEMS_MAX`. Default `SEARCH.MAX_DEFAULT`. */
  max?: number;
  /**
   * With no item to show: the follow-up buttons, by capability name (an app's capability or a
   * browser one, e.g. the catalogue or `contact`); the server drops those the caller may not run.
   */
  empty?: { actions?: readonly string[] };
  when?: When;
}

/** Id of the fit question of the item at `index` (ids stay opaque to Jev). */
export const searchFitId = (index: number) => `fit_${index}`;
/** Id of the exclusion question of the item at `index`. */
export const searchExcludeId = (index: number) => `exclude_${index}`;
/** Id of the exclusion gate: do the texts name something to avoid at all. */
export const SEARCH_GATE_ID = 'exclude_named';

/**
 * The Jev state: the visitor's texts under the source's subject, verbatim. One text as is; two:
 * the first description and the latest message, which wins where they differ.
 *
 * @param subject - `SearchSource.subject`
 * @param texts - 1 or 2 texts
 * @returns Jev state
 */
export function buildSearchState(subject: string, texts: readonly string[]): Record<string, string> {
  const [first, latest] = texts;
  if (first === undefined) throw new Error('No text to score against');
  if (latest === undefined) return { [`${subject} (verbatim)`]: first };
  return {
    [`${subject}: first description (verbatim)`]: first,
    [`${subject}: latest message (verbatim), wins where it differs from the first`]: latest,
  };
}

/**
 * ONE Jev request: per item a `score` question over `SEARCH_FIT_LEVELS`; with the source's
 * exclusion rule, one `noul` gate and, per item whose `exclusionText` is a string, a `noul`.
 *
 * @param model - Jev model
 * @param source - The app's source
 * @param texts - The visitor's texts
 * @returns The Jev request
 * @throws {Error} Two items share an id
 */
export function buildSearchRequest(
  model: string,
  source: SearchSource,
  texts: readonly string[]
): JevRequest {
  const ids = new Set<string>();
  for (const item of source.items) {
    if (ids.has(item.id)) throw new Error(`Search source returned item id "${item.id}" twice`);
    ids.add(item.id);
  }
  const questions: Record<string, JevQuestion> = {};
  const { exclusion } = source;
  if (exclusion)
    questions[SEARCH_GATE_ID] = {
      type: 'noul',
      instructions: `Does the state name ${exclusion.avoid}?`,
      criteria: {
        true: `The state names ${exclusion.avoid}`,
        false: `The state names nothing of the kind: ${exclusion.avoid}`,
      },
    };
  source.items.forEach((item, index) => {
    questions[searchFitId(index)] = {
      type: 'score',
      instructions: `${item.text}\n\n${source.question}`,
      criteria: SEARCH_FIT_LEVELS,
    };
    if (exclusion && typeof item.exclusionText === 'string')
      questions[searchExcludeId(index)] = {
        type: 'noul',
        instructions: `${exclusion.field} of this item: ${item.exclusionText}\n\nDoes the state name ${exclusion.avoid} that this item's ${exclusion.field} contains?`,
        criteria: {
          true: `The state names ${exclusion.avoid}, and this item's ${exclusion.field} contains it or a close derivative`,
          false: `The state names nothing of the kind, or this item's ${exclusion.field} does not contain it`,
        },
      };
  });
  return { model, state: buildSearchState(source.subject, texts), questions };
}

function answerOf<T extends 'score' | 'noul'>(response: JevResponse, id: string, type: T): number {
  const answer = response.answers[id];
  if (answer?.type !== type) throw new Error(`Jev answer ${id} is missing or not a ${type}`);
  return answer.type === 'score' ? answer.score : (answer as { noul: number }).noul;
}

/** An item with its fit score. */
export interface SearchScored {
  item: SearchItem;
  score: number;
}

const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The items at or above the cut that are not excluded, best first: score descending, then `rank`
 * (lower first, unranked last), then id. Excluded: an exclusion answer at or above
 * `SEARCH.EXCLUDE_MIN`; an item without `exclusionText` when the gate is at or above it.
 *
 * @param request - The Jev request sent
 * @param items - The source's items, in the request's order
 * @param response - Validated Jev response
 * @param cut - Fit level an item must reach
 * @returns Eligible items, ranked (not cut to `max`)
 */
export function rankSearchItems(
  request: JevRequest,
  items: readonly SearchItem[],
  response: JevResponse,
  cut: number
): SearchScored[] {
  const gated = Object.hasOwn(request.questions, SEARCH_GATE_ID);
  const named = gated && answerOf(response, SEARCH_GATE_ID, 'noul') >= SEARCH.EXCLUDE_MIN;
  return items
    .map((item, index) => {
      const excludeId = searchExcludeId(index);
      const excluded = Object.hasOwn(request.questions, excludeId)
        ? answerOf(response, excludeId, 'noul') >= SEARCH.EXCLUDE_MIN
        : named;
      return { item, score: answerOf(response, searchFitId(index), 'score'), excluded };
    })
    .filter((entry) => !entry.excluded && entry.score >= cut)
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.item.rank ?? Number.POSITIVE_INFINITY) - (b.item.rank ?? Number.POSITIVE_INFINITY) ||
        byId(a.item.id, b.item.id)
    )
    .map(({ item, score }) => ({ item, score }));
}

/**
 * The best group among the eligible items: the highest sum of its best `max` scores (a tie goes
 * to the group whose best item ranks first), kept only when it holds more than half of the items
 * shown (owner 2026-12-09: a brand above two products of another of three read as a contradiction).
 *
 * @param ranked - Eligible items, ranked
 * @param max - Scores summed per group, and the items shown
 * @returns The group, or null
 */
export function searchGroup(ranked: readonly SearchScored[], max: number): SearchGroup | null {
  const groups = new Map<string, { group: SearchGroup; scores: number[] }>();
  for (const { item, score } of ranked) {
    if (!item.group) continue;
    const entry = groups.get(item.group.id);
    if (entry) entry.scores.push(score);
    else groups.set(item.group.id, { group: item.group, scores: [score] });
  }
  let best: SearchGroup | null = null;
  let bestSum = Number.NEGATIVE_INFINITY;
  for (const { group, scores } of groups.values()) {
    // `ranked` is best first: a group's first `max` scores are its best
    const sum = scores.slice(0, max).reduce((total, s) => total + s, 0);
    if (sum > bestSum) {
      best = group;
      bestSum = sum;
    }
  }
  if (!best) return null;
  const shown = ranked.slice(0, max);
  const held = shown.filter(({ item }) => item.group?.id === best.id).length;
  return held * 2 > shown.length ? best : null;
}

const RecordSchema = v.record(v.string(), v.unknown());

/**
 * The `search` built-in (see the file header).
 *
 * @param o - The app's source, card kind, cut, max, `when`
 * @returns The capability
 * @throws {Error} `cut` or `max` out of bounds
 */
export function search<P = unknown>(o: SearchOptions<P>): Capability<P> {
  const cut = o.cut ?? SEARCH.CUT_DEFAULT;
  const max = o.max ?? SEARCH.MAX_DEFAULT;
  if (!Number.isInteger(cut) || cut < 0 || cut >= SEARCH_FIT_LEVELS.length)
    throw new Error(`search: cut must be 0 to ${SEARCH_FIT_LEVELS.length - 1}`);
  if (!Number.isInteger(max) || max < 1 || max > SEARCH.ITEMS_MAX)
    throw new Error(`search: max must be 1 to ${SEARCH.ITEMS_MAX}`);
  return defineCapability({
    name: 'search',
    when: o.when,
    inputSchema: v.object({
      text: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(AI_LIMITS.TEXT_MAX)),
    }),
    outputSchema: v.object({
      /** Only when there is no item: `capability.search.empty`. */
      text: v.optional(v.string()),
      cards: v.object({ kind: v.string(), items: v.array(RecordSchema) }),
      group: v.nullable(v.object({ id: v.string(), label: v.string(), card: RecordSchema })),
    }),
    annotations: READ_ONLY,
    fill: { text: 'history' },
    rateLimits: ROUTE_LIMITS,
    handler: async (input, ctx) => {
      const nothing = {
        resultType: 'complete' as const,
        structuredContent: {
          text: ctx.t('capability.search.empty'),
          cards: { kind: o.card, items: [] },
          group: null,
        },
        actions: (o.empty?.actions ?? []).map((name) => ({ name })),
      };
      const source = await o.source(ctx.caller, ctx.platform);
      if (source.items.length === 0) return nothing;
      const first = ctx.history.find((item) => item.role === 'user')?.text;
      const texts = first !== undefined && first !== input.text ? [first, input.text] : [input.text];
      const request = buildSearchRequest(ctx.jev.model, source, texts);
      const { response } = await ctx.jev.call(request, {
        apiKey: ctx.jev.apiKey(),
        longContext: JSON.stringify(request).length > SEARCH.LONG_CONTEXT_CHARS,
      });
      const ranked = rankSearchItems(request, source.items, response, cut);
      if (ranked.length === 0) return nothing;
      return {
        resultType: 'complete',
        structuredContent: {
          cards: { kind: o.card, items: ranked.slice(0, max).map(({ item }) => item.card) },
          group: searchGroup(ranked, max),
        },
      };
    },
  });
}
