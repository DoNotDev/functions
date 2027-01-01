/**
 * @fileoverview The admin function of the bot - Supabase Edge Function adapter (thin)
 * @description One deployed function `ai-admin` (`AI_ADMIN_FUNCTION`), one path per operation
 * (`POST ai-admin/<operation>`, `AI_ADMIN_OPERATIONS`: publish, restore, approve / refuse, report
 * reply, unanswered handled, stats, capabilities, texts, script). Each path is a
 * `createSupabaseHandler` with the role `admin` (a tenant's function: its operation's `task`,
 * {@link serveAIAdmin}), like an app's own admin functions: the session's CRUD role
 * (`app_metadata.role`), checked on the server before anything runs; its own rate-limit counter
 * (`ai-admin-<operation>`) and body cap. The caller is named as on the `ai` function (the app's
 * `resolveCaller`, else the session's account), the run's dependencies are the `ai` function's
 * (`aiRunDeps`: Postgres stores, framework texts, Jev, the caller's counter: an approved task
 * runs its capability with them, as its requester: `platformOfCaller`), and the provider-free `runAIAdmin` answers. Not the `ai`
 * function: nothing here is a capability, listed, routed or reachable through MCP. Reads and
 * edits of plain rows (reports, faq entries, the draft; versions and turns read only) are the
 * generated CRUD of the `ai_*` entities.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import {
  admitsAudience,
  AI_ADMIN_FUNCTION,
  AI_TENANT_ACCESS,
  describeAudience,
  ERROR_CODES,
  IDEMPOTENCY_KEY_HEADER,
  isAdminCaller,
  normalizeAudience,
  USER_ROLES,
} from '@donotdev/core/server';
import type { AIBotTask } from '@donotdev/core/server';

import { aiAdminOperations } from '../../shared/ai/admin/operations.js';
import type { AIAdminOptions } from '../../shared/ai/admin/operations.js';
import { runAIAdmin } from '../../shared/ai/admin/run.js';
import type { AIRegistry } from '../../shared/ai/capabilities/define.js';
import { aiSubpath } from '../../shared/ai/capabilities/dispatch.js';
import type { ChatRouteJev } from '../../shared/ai/capabilities/route.js';
import { DoNotDevError, httpError, httpErrorOf } from '../../shared/errorHandling.js';
import { readIdempotencyKey } from '../../shared/idempotency/index.js';
import { corsPreflight, createSupabaseHandler, jsonResponse } from '../baseFunction.js';
import type { SupabaseHandlerContext } from '../baseFunction.js';
import { withMemberships } from '../caller.js';
import { aiCaller, aiJev, aiRunDeps, platformOfCaller } from './createAIFunction.js';

/** Options of {@link createAIAdminFunction}. */
export interface AIAdminFunctionOptions extends AIAdminOptions<SupabaseHandlerContext> {
  /** The app's AI (`defineAI`), on the Supabase handler context: the one its `ai` function serves. */
  ai: AIRegistry<SupabaseHandlerContext>;
  /** Jev client, injectable for tests. Default `callJev`. */
  call?: ChatRouteJev['call'];
}

/**
 * Creates the `ai-admin` Edge Function: the bot's management for the app's admins (see the file
 * header). Needs the `ai_*` entities' SQL (`@donotdev/ai/entities`) and the framework server
 * SQL (limiter, idempotency; `dn deploy` applies it), like the `ai` function. Secrets: `TYPESAFE_API_KEY` (an approved task
 * whose capability asks Jev), the e-mail provider's key of `reportReply`.
 *
 * @param options - The app's AI, how report replies are mailed, the sitemap of the FAQ crawl
 *   (`faqSync`), an optional Jev client
 * @returns `(req: Request) => Promise<Response>` for `Deno.serve`
 *
 * @example
 * ```typescript
 * // supabase/functions/ai-admin/index.ts
 * import { createAIAdminFunction } from '@donotdev/functions/supabase';
 * import { ai, reportReply } from '../_shared/ai.ts';
 *
 * Deno.serve(createAIAdminFunction({ ai, reportReply }));
 * ```
 */
export function createAIAdminFunction(options: AIAdminFunctionOptions): (req: Request) => Promise<Response> {
  return serveAIAdmin(options, null);
}

/**
 * Refuses a caller the operation's audience does not admit on this bot: the app's admins on its own
 * bot, `AI_TENANT_ACCESS` on a tenant's (the bot's id is the tenant's). An admin's memberships
 * decide nothing, so they are not read.
 */
async function requireTask(ctx: SupabaseHandlerContext, tenantId: string | null, task: AIBotTask): Promise<void> {
  const { caller } = isAdminCaller(ctx.session.caller)
    ? ctx.session
    : await withMemberships(ctx.session, ctx.supabaseCaller());
  const rules = normalizeAudience(tenantId === null ? USER_ROLES.ADMIN : AI_TENANT_ACCESS[task]);
  if (!admitsAudience(rules, caller, { owners: [], scope: 'bot' }, { bot: tenantId }))
    throw new DoNotDevError(`Not allowed: needs ${describeAudience(rules)}`, ERROR_CODES.PERMISSION_DENIED);
}

/**
 * The `ai-admin` function of one bot: the app's own ({@link createAIAdminFunction}: its admins, all
 * of it), or a tenant's (`createTenantAIAdminFunction`: each operation for whom `AI_TENANT_ACCESS`
 * names). Not exported by the package.
 *
 * @param options - The bot's options
 * @param tenantId - The tenant the bot belongs to, or null for the app's own
 * @returns The request handler, on paths without the tenant (`ai-admin/<operation>`)
 */
export function serveAIAdmin(
  options: AIAdminFunctionOptions,
  tenantId: string | null
): (req: Request) => Promise<Response> {
  const { ai } = options;
  const jev = aiJev(ai, options.call);
  const operations = aiAdminOperations<SupabaseHandlerContext>(options);
  const handlers = new Map<string, (req: Request) => Promise<Response>>();
  for (const [name, { task }] of operations)
    handlers.set(
      name,
      createSupabaseHandler(
        `${AI_ADMIN_FUNCTION}-${name}`,
        v.unknown(),
        async (body, ctx) => {
          await requireTask(ctx, tenantId, task);
          let idempotencyKey: string | null;
          try {
            idempotencyKey = readIdempotencyKey(ctx.headers.get(IDEMPOTENCY_KEY_HEADER), body);
          } catch (error) {
            if (error instanceof DoNotDevError) {
              const refused = httpErrorOf(error);
              return jsonResponse(refused.body, refused.status);
            }
            throw error;
          }
          const response = await runAIAdmin(
            ai,
            operations,
            { name, body, idempotencyKey, identity: await aiCaller(ai, ctx), channel: 'http' },
            {
              ...aiRunDeps(ai, ctx, jev),
              platformOf: async (identity) =>
                identity.sub === ctx.uid
                  ? ctx
                  : platformOfCaller(
                      identity.sub === null ? null : { sub: identity.sub, clientId: identity.act?.sub ?? null },
                      { tenantId, caller: ctx.caller, headers: ctx.headers }
                    ),
            }
          );
          return jsonResponse(response.body, response.status);
        },
        tenantId === null ? 'admin' : 'user'
      )
    );

  return async (req: Request): Promise<Response> => {
    if (req.method === 'OPTIONS') return corsPreflight('POST, OPTIONS');
    const url = new URL(req.url);
    const handler = handlers.get(decodeURIComponent(aiSubpath(url.pathname, '', AI_ADMIN_FUNCTION)));
    if (!handler) {
      const unknown = httpError(ERROR_CODES.NOT_FOUND, 'Unknown path');
      return jsonResponse(unknown.body, unknown.status);
    }
    if (req.method !== 'POST')
      return jsonResponse({ error: 'Method not allowed', code: 'method-not-allowed' }, 405, { Allow: 'POST' });
    return handler(req);
  };
}
