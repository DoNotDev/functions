// packages/functions/src/shared/ai/admin/schemas.ts

/**
 * @fileoverview The Valibot pieces the bot's management shares
 * @description The fields and records the admin function's operations (`./operations.ts`) and
 * the stores that read the `ai_*` tables back (`createPostgresAIStores`) validate alike: a stored
 * turn's `message`, ids, languages, names, counts. A bot's settings and a button are
 * `@donotdev/core`'s (`ai/schemas.ts`), shared with the entities' CRUD validation. Each record has the shape of its `@donotdev/core` wire
 * type (`types/src/ai/admin.ts`), checked where it is used.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { AILanguageTagSchema, AINameSchema, AI_RESULT_TYPES, UUID_PATTERN } from '@donotdev/core/server';
import type { ChatTurnMessage } from '@donotdev/core/server';

/** A stored row's UUID as the server returns it. */
export const Uuid = v.pipe(v.string(), v.uuid());
/** A language tag as stored (`fr`, `fr-CA`): `AILanguageTagSchema` of `@donotdev/core`. */
export const Language = AILanguageTagSchema;
/** A bot id, capability name, key or account id: `AINameSchema` of `@donotdev/core`. */
export const Name = AINameSchema;
/** A count. */
export const Count = v.pipe(v.number(), v.integer(), v.minValue(0));
/** A stored row's UUID as an input: a pattern, not `format: uuid`, so a form (and the chat) can ask for it. */
export const UuidInput = v.pipe(v.string(), v.regex(new RegExp(UUID_PATTERN)));

/** A bot's settings and a button: the schemas the entities share (`@donotdev/core`, `ai/schemas.ts`). */
export { AIActionSchema as ActionSchema, BotSettingsSchema } from '@donotdev/core/server';

/** The discriminating keys of a stored `message`: a call's result, a route's result, an error body. */
const TurnMessageKeys = v.union([
  v.looseObject({ resultType: v.picklist(AI_RESULT_TYPES) }),
  v.looseObject({ outcome: v.string() }),
  v.object({ error: v.string(), code: v.string() }),
]);

/**
 * A turn's `message` as `ai_turn_append` stored it (`ChatTurnMessage`: what the server sent back,
 * as sent), checked by its discriminating keys; the rest is the server's own answer. A widget
 * renders it with its own message view. Shared by the stores that read it back.
 */
export const ChatTurnMessageSchema = v.custom<ChatTurnMessage>((value) => v.is(TurnMessageKeys, value));

/** A persona (`defineAI` `personas`): its id and its label, rendered. */
export const PersonaLabelSchema = v.object({ id: Name, label: v.string() });
