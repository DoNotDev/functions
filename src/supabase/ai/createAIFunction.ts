// packages/functions/src/supabase/ai/createAIFunction.ts

/**
 * @fileoverview The `ai` function - Supabase Edge Function adapter (thin)
 * @description One deployed function `ai` (`AI_ROUTE.FUNCTION`), one path per endpoint
 * (`POST ai/list`, `ai/route`, `ai/<capability>`; `GET ai/describe`,
 * `ai/openapi.json`; `ai/mcp`, the MCP wrapper for agents). This file only adapts Supabase to the provider-free core
 * (`shared/ai/capabilities`): it reads the request, names the operation (`aiOperation`, before any
 * auth), lets `createSupabaseHandler` authenticate (guests included) and rate-limit each POST path
 * on its own counter (`ai-<name>`, its limits), takes the caller's `sub` from the session the
 * handler verified (or the app's `resolveCaller`), builds the Postgres stores, the Jev client
 * (the router's and the built-ins' questions, one secret) and the router's counters (the framework's rate limiter, per account else client IP), and writes the core's
 * status and body. GET paths need no caller. Every path is rate-limited and its body capped
 * (`MAX_BODY_BYTES`): POST paths by `createSupabaseHandler`, GET paths and `ai/mcp` per client IP
 * before anything else (the agent's token is checked after). It reuses the base function's env,
 * admin client and CORS / JSON helpers. `ai/mcp` has its own auth: the agent's bearer token,
 * by default a token of the project's Supabase Auth (its OAuth 2.1 server issues them to
 * agents), checked with `auth.getUser` (`supabaseAgentToken`), else the app's `mcp.verifyToken`;
 * it is never forwarded. An agent call's handler context has the user as `uid` and no user
 * client (`supabaseCaller` throws: read with `supabaseAdmin` and check ownership in the
 * handler); its calls count on the same rate limiter, per user. Framework texts are the core package's
 * `ai_<lang>.json` (`capability.*`), imported as JSON modules (Deno resolves them through the
 * package's `./locales/*` export).
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import * as v from 'valibot';

import aiAr from '@donotdev/core/locales/lazy/ai_ar.json' with { type: 'json' };
import aiDa from '@donotdev/core/locales/lazy/ai_da.json' with { type: 'json' };
import aiDe from '@donotdev/core/locales/lazy/ai_de.json' with { type: 'json' };
import aiEn from '@donotdev/core/locales/lazy/ai_en.json' with { type: 'json' };
import aiEs from '@donotdev/core/locales/lazy/ai_es.json' with { type: 'json' };
import aiFr from '@donotdev/core/locales/lazy/ai_fr.json' with { type: 'json' };
import aiIt from '@donotdev/core/locales/lazy/ai_it.json' with { type: 'json' };
import aiJa from '@donotdev/core/locales/lazy/ai_ja.json' with { type: 'json' };
import aiKo from '@donotdev/core/locales/lazy/ai_ko.json' with { type: 'json' };
import aiNl from '@donotdev/core/locales/lazy/ai_nl.json' with { type: 'json' };
import aiPl from '@donotdev/core/locales/lazy/ai_pl.json' with { type: 'json' };
import aiPt from '@donotdev/core/locales/lazy/ai_pt.json' with { type: 'json' };
import aiZh from '@donotdev/core/locales/lazy/ai_zh.json' with { type: 'json' };
import {
  AI_ROUTE,
  ERROR_CODES,
  getClientIp,
  JEV,
  rateLimitKey,
  readJwtPayload,
} from '@donotdev/core/server';
import type { RequestCaller } from '@donotdev/core/server';

import type { AIRegistry } from '../../shared/ai/capabilities/define.js';
import {
  aiOperation,
  aiSubpath,
  describeAI,
  dispatchAI,
} from '../../shared/ai/capabilities/dispatch.js';
import type { AIHttpResponse } from '../../shared/ai/capabilities/dispatch.js';
import { handleMcp } from '../../shared/ai/capabilities/mcp.js';
import type { AgentToken } from '../../shared/ai/capabilities/mcp.js';
import type { ChatRouteJev } from '../../shared/ai/capabilities/route.js';
import { flattenMessages } from '../../shared/ai/capabilities/translate.js';
import type { Messages } from '../../shared/ai/capabilities/translate.js';
import { callJev } from '../../shared/ai/jev.js';
import { httpError } from '../../shared/errorHandling.js';
import { logger } from '../../shared/logger.js';
import {
  bodyTooLarge,
  corsPreflight,
  createAdminClient,
  createSupabaseHandler,
  getEnv,
  jsonResponse,
  rateLimitCaller,
  readJsonBody,
} from '../baseFunction.js';
import type { SupabaseHandlerContext } from '../baseFunction.js';
import { checkRateLimitWithPostgres, isRateLimitBlocked } from '../utils/rateLimiter.js';
import { createPostgresAIStores } from './postgresStores.js';

/** Options of {@link createAIFunction}. */
export interface AIFunctionOptions {
  /** The app's AI (`defineAI`), on the Supabase handler context. */
  ai: AIRegistry<SupabaseHandlerContext>;
  /** Jev client, injectable for tests. Default `callJev`. */
  call?: ChatRouteJev['call'];
  /**
   * The MCP wrapper (`ai/mcp`). Absent: `ai/mcp` answers 404. `resource` is enough with the
   * project's Supabase Auth as the authorization server (its OAuth 2.1 server on).
   */
  mcp?: {
    /**
     * The public URL clients call (e.g. `https://shop.example/mcp`, rewritten by the app's host
     * to `<SUPABASE_URL>/functions/v1/ai/mcp`): the protected-resource metadata's `resource`, and
     * its base in the 401 `WWW-Authenticate` (`<resource>/.well-known/oauth-protected-resource`).
     */
    resource: string;
    /** Authorization servers issuing agent tokens. Default: `[<SUPABASE_URL>/auth/v1]`. */
    authorizationServers?: readonly string[];
    /** The token check. Default: {@link supabaseAgentToken} (a Supabase Auth token). */
    verifyToken?: (token: string) => Promise<AgentToken | null>;
  };
}

/**
 * Verifies a token of the project's Supabase Auth with `auth.getUser`: Auth checks it on the
 * server, session included, so a revoked grant or a signed-out session stops at once, whatever
 * the project's signing keys. The agent is the token's `client_id` claim (OAuth 2.1 server
 * tokens carry it), read once the token is verified; a session token without it is the user's
 * own (no agent).
 *
 * @param supabaseAdmin - The admin client
 * @param token - The bearer token
 * @returns The user and the agent, or null when Auth refuses the token
 */
export async function supabaseAgentToken(
  supabaseAdmin: SupabaseClient,
  token: string
): Promise<AgentToken | null> {
  const {
    data: { user },
    error,
  } = await supabaseAdmin.auth.getUser(token);
  if (error || !user) return null;
  const clientId = readJwtPayload(token)?.client_id;
  return { sub: user.id, clientId: typeof clientId === 'string' && clientId ? clientId : null };
}

/**
 * The Jev key (`JEV.API_KEY_ENV`), read per call: a missing secret fails that call, never the
 * cold start. Shared by the router and the functions that ask Jev.
 *
 * @returns The key
 * @throws {Error} The variable is missing
 */
export function jevApiKey(): string {
  const key = getEnv(JEV.API_KEY_ENV);
  if (!key) throw new Error(`Missing environment variable: ${JEV.API_KEY_ENV}`);
  return key;
}

const LOCALES: Readonly<Record<string, unknown>> = {
  ar: aiAr,
  da: aiDa,
  de: aiDe,
  en: aiEn,
  es: aiEs,
  fr: aiFr,
  it: aiIt,
  ja: aiJa,
  ko: aiKo,
  nl: aiNl,
  pl: aiPl,
  pt: aiPt,
  zh: aiZh,
};

const flattened = new Map<string, Messages | undefined>();

/**
 * The framework's `capability.*` texts of a language, flat (the first text layer of the core);
 * undefined for a language the framework does not ship. Flattened once per language.
 *
 * @param language - A language code (`fr`; `fr-CA` is tried as `fr` by the text layers)
 * @returns Flat texts, or undefined
 */
export function aiFrameworkTexts(language: string): Messages | undefined {
  if (!flattened.has(language)) {
    const tree = LOCALES[language] as { capability?: unknown } | undefined;
    flattened.set(language, tree ? flattenMessages(tree.capability ?? {}, 'capability') : undefined);
  }
  return flattened.get(language);
}

/** The JSON response of the core, with CORS. */
function write(response: AIHttpResponse): Response {
  return jsonResponse(response.body, response.status, response.headers);
}

/**
 * Creates the `ai` Edge Function: every endpoint of the app's AI behind one function (see the
 * file header). Needs the `ai_*` entities' SQL (`@donotdev/ai/entities`) and the limiter's
 * migration, like every framework function. Secret: `TYPESAFE_API_KEY` (Jev, for `ai/route`).
 *
 * @param options - The app's AI, an optional Jev client, the MCP wrapper's token check
 * @returns `(req: Request) => Promise<Response>` for `Deno.serve`
 *
 * @example
 * ```typescript
 * // supabase/functions/ai/index.ts
 * import { createAIFunction } from '@donotdev/functions/supabase';
 * import { ai } from '../_shared/ai.ts';
 *
 * Deno.serve(createAIFunction({ ai }));
 * // with agents (Supabase Auth's OAuth 2.1 server on): createAIFunction({ ai, mcp: { resource: 'https://shop.example/mcp' } })
 * ```
 */
export function createAIFunction(options: AIFunctionOptions): (req: Request) => Promise<Response> {
  const { ai } = options;
  const jev: ChatRouteJev = {
    call: options.call ?? callJev,
    apiKey: jevApiKey,
    model: ai.definition.jev.model,
  };
  // one handler per POST path: each its own rate-limit counter and limits
  const handlers = new Map<string, (req: Request) => Promise<Response>>();

  /**
   * A path answered outside `createSupabaseHandler` (GET `describe` / `openapi.json`, `ai/mcp`):
   * first the client IP's counter (`ai-<path>`, the cheap limit) and the body cap, before any
   * token check; then `answer`.
   */
  const outside = async (
    req: Request,
    operation: string,
    answer: (supabaseAdmin: SupabaseClient, body: unknown) => Promise<AIHttpResponse>
  ): Promise<Response> => {
    try {
      const supabaseAdmin = createAdminClient();
      const client: RequestCaller = { kind: 'guest', ip: getClientIp(req.headers) };
      const limited = await rateLimitCaller(supabaseAdmin, operation, client, AI_ROUTE.CHEAP_RATE_LIMIT);
      if (limited) return limited;
      const read = req.method === 'POST' ? await readJsonBody(req) : { body: null };
      if (!read) return bodyTooLarge();
      return write(await answer(supabaseAdmin, read.body));
    } catch (error) {
      await logger.error(`[${operation}] Error`, { error });
      return write(httpError(ERROR_CODES.INTERNAL, 'Internal error'));
    }
  };

  const mcp = (
    req: Request,
    path: string,
    o: NonNullable<AIFunctionOptions['mcp']>
  ): Promise<Response> =>
    outside(req, 'ai-mcp', (supabaseAdmin, body) =>
      handleMcp(
        { method: req.method, path, headers: req.headers, body },
        {
          ai,
          resource: o.resource,
          authorizationServers: o.authorizationServers ?? [`${getEnv('SUPABASE_URL')}/auth/v1`],
          verifyToken: o.verifyToken ?? ((token) => supabaseAgentToken(supabaseAdmin, token)),
          stores: createPostgresAIStores(supabaseAdmin, ai.definition.bot),
          frameworkTexts: aiFrameworkTexts,
          jev,
          allow: async (agent, operation, limit) => {
            const key = rateLimitKey(operation, { kind: 'user', uid: agent.sub });
            return (await checkRateLimitWithPostgres(supabaseAdmin, key, limit)).allowed;
          },
          platform: (agent): SupabaseHandlerContext => ({
            uid: agent.sub,
            userRole: 'user',
            guest: false,
            caller: { kind: 'user', uid: agent.sub },
            supabaseAdmin,
            supabaseCaller: () => {
              throw new Error('ai/mcp: an agent call has no user session (no token passthrough)');
            },
            headers: req.headers,
          }),
        }
      )
    );

  return async (req: Request): Promise<Response> => {
    if (req.method === 'OPTIONS') return corsPreflight('GET, POST, OPTIONS');
    const url = new URL(req.url);
    const op = aiOperation(ai, req.method, aiSubpath(url.pathname, url.search));
    if (!('kind' in op)) return write(op);

    if (op.kind === 'mcp')
      return options.mcp
        ? mcp(req, op.path, options.mcp)
        : write(httpError(ERROR_CODES.NOT_FOUND, 'Unknown path'));

    if (op.kind === 'get')
      return outside(req, `ai-${op.name}`, (supabaseAdmin) =>
        describeAI(ai, op, {
          stores: createPostgresAIStores(supabaseAdmin, ai.definition.bot),
          frameworkTexts: aiFrameworkTexts,
          serverUrl: `${getEnv('SUPABASE_URL')}/functions/v1`,
        })
      );

    let handler = handlers.get(op.name);
    if (!handler) {
      handler = createSupabaseHandler(
        op.operation,
        v.unknown(),
        async (body, ctx) => {
          const identity = ai.definition.resolveCaller
            ? await ai.definition.resolveCaller(ctx)
            : { sub: ctx.guest ? null : ctx.uid };
          const response = await dispatchAI(
            ai,
            op,
            { headers: ctx.headers, body, identity },
            {
              stores: createPostgresAIStores(ctx.supabaseAdmin, ai.definition.bot),
              platform: ctx,
              frameworkTexts: aiFrameworkTexts,
              jev,
              spend: async (operation, limits) =>
                (
                  await checkRateLimitWithPostgres(
                    ctx.supabaseAdmin,
                    rateLimitKey(operation, ctx.caller),
                    ctx.guest ? limits.guest : limits.user
                  )
                ).allowed,
              counters: {
                blocked: (operation) =>
                  isRateLimitBlocked(ctx.supabaseAdmin, rateLimitKey(operation, ctx.caller)),
                count: async (operation, limit) =>
                  (
                    await checkRateLimitWithPostgres(
                      ctx.supabaseAdmin,
                      rateLimitKey(operation, ctx.caller),
                      limit
                    )
                  ).allowed,
              },
            }
          );
          return write(response);
        },
        'guest',
        undefined,
        { rateLimit: op.limits.user, guests: { rateLimit: op.limits.guest } }
      );
      handlers.set(op.name, handler);
    }
    return handler(req);
  };
}
