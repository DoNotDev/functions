// packages/functions/src/shared/ai/chatRoute.ts

/**
 * @fileoverview Chatbot typed-text router (server)
 * @description Which branch of a bot's tree a visitor's typed text means: ONE Jev `choice`
 * question over the candidates the widget sends (the current step's buttons and the release's
 * intents, translated in the visitor's language) plus a reserved "none". Jev only picks among the
 * tree's written answers, it never writes text. Runtime-agnostic: the Jev call and the key are
 * injected; the Supabase handler is `createChatRouteFunction`.
 *
 * @version 0.1.0
 * @since 0.3.3
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { CHAT_ROUTE } from '@donotdev/core/server';
import type {
  ChatRouteRequest,
  ChatRouteResult,
  JevRequest,
  JevResponse,
} from '@donotdev/core/server';

import type { JevCallOptions, JevCallResult } from './jev.js';

const text = (max: number) =>
  v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(max));

/** Body of the route function (`ChatRouteRequest`): limits from `CHAT_ROUTE`. */
export const ChatRouteRequestSchema = v.object({
  text: text(CHAT_ROUTE.TEXT_MAX),
  candidates: v.pipe(
    v.array(
      v.object({
        id: text(CHAT_ROUTE.ID_MAX),
        intent: text(CHAT_ROUTE.INTENT_MAX),
      })
    ),
    v.minLength(1),
    v.maxLength(CHAT_ROUTE.CANDIDATES_MAX),
    v.check(
      (list) => new Set(list.map((c) => c.id)).size === list.length,
      'candidate ids must be unique'
    ),
    v.check(
      (list) => list.every((c) => c.id !== CHAT_ROUTE.NONE),
      `candidate id "${CHAT_ROUTE.NONE}" is reserved`
    )
  ),
});

/** Meaning of the reserved "none" answer, as Jev reads it. */
const NONE_MEANING = 'None of these: the message asks for something else';

/**
 * The Jev request: one `choice` question `route` whose criteria are the candidates' meanings plus
 * `none`; the visitor's text is the state.
 *
 * @param model - Jev model (`AIAppConfig.jev.model`)
 * @param request - Validated route request
 * @returns Jev request
 */
export function buildChatRouteRequest(
  model: string,
  request: ChatRouteRequest
): JevRequest {
  const criteria: Record<string, string> = {};
  for (const candidate of request.candidates)
    criteria[candidate.id] = candidate.intent;
  criteria[CHAT_ROUTE.NONE] = NONE_MEANING;
  return {
    model,
    state: request.text,
    questions: {
      route: {
        type: 'choice',
        instructions: 'Which of these does the visitor message ask for?',
        criteria,
      },
    },
  };
}

/**
 * The routed candidate id; null when Jev chose `none` or is not confident enough
 * (under `CHAT_ROUTE.MIN_CONFIDENCE`).
 *
 * @param response - Validated Jev response
 * @returns Candidate id or null
 * @throws {Error} The `route` answer is missing or not a choice
 */
export function chatRouteTarget(response: JevResponse): string | null {
  const answer = response.answers.route;
  if (!answer || answer.type !== 'choice')
    throw new Error('Jev route answer is missing or not a choice');
  if (
    answer.choice === CHAT_ROUTE.NONE ||
    answer.confidence < CHAT_ROUTE.MIN_CONFIDENCE
  ) {
    return null;
  }
  return answer.choice;
}

/** The Jev client, its key and model, injected. */
export interface ChatRouteJev {
  call: (
    request: JevRequest,
    options: JevCallOptions
  ) => Promise<JevCallResult>;
  /** Read per call: a missing key throws then (fail loud), never at cold start. */
  apiKey: () => string;
  model: string;
}

/**
 * Routes one typed text: one Jev call, the target and its cost.
 *
 * @param jev - Jev client, key and model
 * @param request - Validated route request
 * @returns Target (or null) and the call's cost
 */
export async function routeChatText(
  jev: ChatRouteJev,
  request: ChatRouteRequest
): Promise<ChatRouteResult> {
  const { response, cost } = await jev.call(
    buildChatRouteRequest(jev.model, request),
    { apiKey: jev.apiKey() }
  );
  return { target: chatRouteTarget(response), cost };
}
