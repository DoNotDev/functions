// packages/functions/src/shared/ai/admin/run.ts

/**
 * @fileoverview Running one operation of the admin function
 * @description The provider-free door of `POST ai-admin/<operation>`, once the adapter has let an
 * admin in (the session's CRUD role, checked on the server) and named the caller (the app's
 * `resolveCaller`, as on the `ai` function). In this order:
 *   1. an unknown operation is 404; a malformed body (`{ language, arguments }`) 400;
 *   2. a caller without an account is refused 403 (an admin has one);
 *   3. a write needs an idempotency key (`Idempotency-Key` header, else the body's
 *      `idempotencyKey`; 400 `AI_ERROR.KEY_MISSING`);
 *   4. a person-only operation (`approve`, `refuse`) called by an agent (`byAgent`): `isError`
 *      with `capability.personOnly.refused`, nothing run;
 *   5. the input is validated (`isError` + issues, nothing run);
 *   6. a write runs once per key (the framework's idempotency, `shared/idempotency`: running 409,
 *      same key with another input 422, completed → replayed); a read just runs;
 *   7. the operation runs with its caller's context (`callerContext`: the texts of the language
 *      under the published settings, the app's AI, the stores, the tester check, the task
 *      runner); its answer must match its output schema (a mismatch is a bug: 500). A thrown
 *      `DoNotDevError` answers its status; anything else is logged and answers 500.
 * Answers are capability results (`CapabilityResult`): `structuredContent`, or `isError` with
 * issues on the fields the console reopens.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { AI_ADMIN_FUNCTION, AI_ERROR, ERROR_CODES } from '@donotdev/core/server';
import type { CallerIdentity, CapabilityResult } from '@donotdev/core/server';

import { DoNotDevError, httpErrorOf } from '../../errorHandling.js';
import { idempotent } from '../../idempotency/index.js';
import { logger } from '../../logger.js';
import { byAgent, createFactResolver } from '../capabilities/caller.js';
import type { AIChannel, AIRegistry } from '../capabilities/define.js';
import { aiError, AILanguageSchema, callerContext, textsFor } from '../capabilities/run.js';
import type { CapabilityResponse, RunDeps } from '../capabilities/run.js';
import { settingsFor } from '../capabilities/stores.js';
import type { AIAdminOperations } from './operations.js';

/** One call of the admin function, as the adapter read it from the request. */
export interface AIAdminRequest {
  /** The operation (the path's last segment). */
  name: string;
  /** The JSON body (an `AIAdminCall`, unchecked). */
  body: unknown;
  /** The key: `Idempotency-Key` header, else the body's `idempotencyKey`. */
  idempotencyKey: string | null;
  identity: CallerIdentity;
  channel: AIChannel;
}

/** The body of `POST ai-admin/<operation>` (`AIAdminCall`). */
const AIAdminCallSchema = v.object({
  language: AILanguageSchema,
  arguments: v.record(v.string(), v.unknown()),
});

/** Where a Valibot issue points, dotted (`texts.fr`), or undefined at the root. */
function issuePath(issue: v.BaseIssue<unknown>): string | undefined {
  const keys = issue.path?.map((item) => String(item.key));
  return keys && keys.length > 0 ? keys.join('.') : undefined;
}

/**
 * Runs one operation of the admin function (see the file header).
 *
 * @param ai - The app's AI (its capabilities, texts, personas, testers)
 * @param operations - The admin operations (`aiAdminOperations`)
 * @param req - The call
 * @param deps - Stores, the adapter's context, framework texts, Jev, counters, clock (an approved
 *   task runs with them)
 * @returns The response to send (status + body)
 *
 * @example
 * ```typescript
 * const res = await runAIAdmin(ai, aiAdminOperations(), {
 *   name: 'stats', body: { language: 'en', arguments: { days: 7 } }, idempotencyKey: null,
 *   identity: { sub: uid }, channel: 'http' }, deps);
 * ```
 */
export async function runAIAdmin<P>(
  ai: AIRegistry<P>,
  operations: AIAdminOperations<P>,
  req: AIAdminRequest,
  deps: RunDeps<P>
): Promise<CapabilityResponse> {
  const { identity, channel } = req;

  // 1. operation, body
  const op = operations.get(req.name);
  if (!op) return aiError(ERROR_CODES.NOT_FOUND, 'Unknown path');
  const parsed = v.safeParse(AIAdminCallSchema, req.body);
  if (!parsed.success) {
    const where = parsed.issues.map((i) => issuePath(i) ?? 'body').join(', ');
    return aiError(ERROR_CODES.INVALID_ARGUMENT, `Malformed call (${where})`);
  }
  const { language } = parsed.output;

  // 2. an account
  if (identity.sub === null) return aiError(ERROR_CODES.PERMISSION_DENIED, 'Not allowed');

  // 3. key
  const key = op.write ? req.idempotencyKey : null;
  if (op.write && !key)
    return aiError(ERROR_CODES.INVALID_ARGUMENT, 'Idempotency-Key required', AI_ERROR.KEY_MISSING);

  const settings = await settingsFor(deps.stores, ai.definition.bot, false);
  const texts = await textsFor(ai, language, settings, deps.frameworkTexts);

  // 4. a person only
  if (op.personOnly && byAgent(channel, identity))
    return {
      status: 200,
      body: {
        resultType: 'complete',
        isError: true,
        issues: [{ message: texts.t('capability.personOnly.refused') }],
      },
    };

  // 5. input
  const input = v.safeParse(op.inputSchema, parsed.output.arguments);
  if (!input.success)
    return {
      status: 200,
      body: {
        resultType: 'complete',
        isError: true,
        issues: input.issues.map((i) => ({ path: issuePath(i), message: i.message })),
      },
    };

  // 7. the run, its answer checked against the output schema
  const respond = async (): Promise<CapabilityResponse> => {
    try {
      const facts = createFactResolver(ai, identity, deps.platform);
      const ctx = callerContext(ai, deps, settings, texts, identity, channel, facts, language);
      const result: CapabilityResult = await op.run(input.output, ctx);
      if (
        result.resultType === 'complete' &&
        !('isError' in result) &&
        !v.safeParse(op.outputSchema, result.structuredContent).success
      )
        throw new Error(`admin operation "${op.name}" returned content outside its outputSchema`);
      return { status: 200, body: result };
    } catch (error) {
      if (error instanceof DoNotDevError) return httpErrorOf(error);
      await logger.error(`[ai-admin] operation "${op.name}" failed`, { error });
      return aiError(ERROR_CODES.INTERNAL, 'Internal error');
    }
  };

  // 6. a write once per key
  if (!op.write) return respond();
  try {
    return await idempotent<CapabilityResponse>(
      deps.stores.idempotency,
      {
        caller: identity.act ? `${identity.sub}#${identity.act.sub}` : identity.sub,
        operation: `${AI_ADMIN_FUNCTION}-${op.name}`,
        key,
        input: input.output,
      },
      respond,
      (response) => response.status === 200
    );
  } catch (error) {
    if (error instanceof DoNotDevError) return httpErrorOf(error);
    throw error;
  }
}
