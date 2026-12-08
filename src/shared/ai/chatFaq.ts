// packages/functions/src/shared/ai/chatFaq.ts

/**
 * @fileoverview Knowledge answers, server side (the reserved `faq` intent)
 * @description One Jev request matches the visitor's question against the bot's knowledge
 * entries the caller reads: a choice among the entries' questions or « none ». The best entry
 * at or above `CHAT_ROUTE.MIN_CONFIDENCE` is the match; its answer is shown verbatim. Pure: the
 * Jev client is injected (`ChatRouteJev`, like the router).
 *
 * @version 0.1.0
 * @since 0.3.3
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { CHAT_AUDIENCES, CHAT_ROUTE } from '@donotdev/core/server';
import type {
  ChatAudience,
  ChatFaqMatch,
  ChatFaqResult,
  JevRequest,
  JevResponse,
} from '@donotdev/core/server';

import type { ChatRouteJev } from './chatRoute.js';

const text = (max: number) =>
  v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(max));

/** Longest language tag (BCP 47, as the release rows store it). */
const LANGUAGE_MAX = 35;

/** Request body of the faq function (`ChatFaqRequest`). */
export const ChatFaqRequestSchema = v.object({
  bot: text(CHAT_ROUTE.ID_MAX),
  text: text(CHAT_ROUTE.TEXT_MAX),
  language: text(LANGUAGE_MAX),
});

/** Jev's « none of these » answer. */
export const CHAT_FAQ_NONE = 'none';

/** Meaning of the « none » answer, as Jev reads it. */
const NONE_MEANING = 'None of these questions: the message asks something else';

/** Jev option id of the entry at `index`. */
export const chatFaqId = (index: number) => `faq_${index}`;

/** A knowledge entry as the faq function reads it (caller's rows). */
export interface ChatFaqEntry extends ChatFaqMatch {
  audience: ChatAudience;
}

/**
 * The entries one question is matched against: one per key, the highest level's when a key
 * exists at several levels the caller reads (a pro reads the pro answer, not the public one).
 *
 * @param rows - The caller's rows of the bot and language
 * @returns One entry per key, in the rows' order
 */
export function chatFaqEntries(rows: readonly ChatFaqEntry[]): ChatFaqEntry[] {
  const best = new Map<string, ChatFaqEntry>();
  for (const row of rows) {
    const kept = best.get(row.key);
    if (!kept || CHAT_AUDIENCES.indexOf(row.audience) > CHAT_AUDIENCES.indexOf(kept.audience)) {
      best.set(row.key, row);
    }
  }
  return [...best.values()];
}

/**
 * The Jev request: which entry's question the visitor's message asks, or « none ».
 *
 * @param model - Jev model
 * @param message - The visitor's typed message
 * @param entries - The entries (at least one)
 * @returns Jev request
 */
export function buildChatFaqRequest(
  model: string,
  message: string,
  entries: readonly ChatFaqMatch[]
): JevRequest {
  const criteria: Record<string, string> = {};
  entries.forEach((entry, index) => {
    criteria[chatFaqId(index)] = entry.question;
  });
  criteria[CHAT_FAQ_NONE] = NONE_MEANING;
  return {
    model,
    state: message,
    questions: {
      faq: {
        type: 'choice',
        instructions: 'Which of these frequently asked questions does the visitor message ask?',
        criteria,
      },
    },
  };
}

/**
 * The match of Jev's answer: the chosen entry when Jev is at least `CHAT_ROUTE.MIN_CONFIDENCE`
 * sure, else none.
 *
 * @param response - Validated Jev response
 * @param entries - The entries of the request, in its order
 * @returns The entry (or null) and Jev's confidence
 * @throws {Error} The `faq` answer is missing or not a choice
 */
export function chatFaqMatch(
  response: JevResponse,
  entries: readonly ChatFaqMatch[]
): { match: ChatFaqMatch | null; confidence: number } {
  const answer = response.answers.faq;
  if (!answer || answer.type !== 'choice') throw new Error('Jev faq answer is missing or not a choice');
  const index = entries.findIndex((_entry, i) => chatFaqId(i) === answer.choice);
  const entry = answer.confidence >= CHAT_ROUTE.MIN_CONFIDENCE ? entries[index] : undefined;
  return {
    match: entry ? { key: entry.key, question: entry.question, answer: entry.answer } : null,
    confidence: answer.confidence,
  };
}

/**
 * Matches the visitor's message against the entries: no entry, no call (no match, no cost).
 *
 * @param jev - Jev client, key and model
 * @param message - The visitor's typed message
 * @param entries - The entries the caller reads ({@link chatFaqEntries})
 * @returns The matched entry (or null), Jev's confidence and cost
 */
export async function matchChatFaq(
  jev: ChatRouteJev,
  message: string,
  entries: readonly ChatFaqMatch[]
): Promise<ChatFaqResult> {
  if (entries.length === 0) return { match: null, confidence: null, cost: null };
  const { response, cost } = await jev.call(buildChatFaqRequest(jev.model, message, entries), {
    apiKey: jev.apiKey(),
  });
  return { ...chatFaqMatch(response, entries), cost };
}
