// packages/functions/src/supabase/ai/createAIFunction.ts

/**
 * @fileoverview The `ai` function - Supabase Edge Function adapter (thin)
 * @description One deployed function `ai` (`AI_ROUTE.FUNCTION`), one path per endpoint
 * (`POST ai/list`, `ai/route`, `ai/<capability>`; `GET ai/describe`,
 * `ai/openapi.json`, `ai/agents` (the MCP server's public summary for the site's llms.txt, with
 * `mcp` only); `ai/mcp`, the MCP wrapper for agents). This file only adapts Supabase to the provider-free core
 * (`shared/ai/capabilities`): it reads the request, names the operation (`aiOperation`, before any
 * auth), lets `createSupabaseHandler` authenticate (guests included) and rate-limit each POST path
 * on its own counter (`ai-<name>`, its limits), takes the caller's `sub` from the session the
 * handler verified (or the app's `resolveCaller`; its calls run on the `http` channel, `ai/mcp`'s
 * on `mcp`: `AIChannel`), builds the Postgres stores, the Jev client
 * (the router's and the built-ins' questions, one secret) and the router's counters (the framework's rate limiter, per account else client IP), and writes the core's
 * status and body. GET paths need no caller. Every path is rate-limited and its body capped
 * (`MAX_BODY_BYTES`): POST paths by `createSupabaseHandler`, GET paths and `ai/mcp` per client IP
 * before anything else (the agent's token is checked after). It reuses the base function's env,
 * admin client and CORS / JSON helpers. `ai/mcp` has its own auth: the agent's bearer token,
 * by default a token of the project's Supabase Auth (its OAuth 2.1 server issues them to
 * agents), checked locally against the project's keys (`supabaseAgentToken`), else the app's
 * `mcp.verifyToken`; it is never sent outside the project. An agent call's handler context has
 * the user as `uid` and `principal` (read through the admin client once per request,
 * `callerById`: role, effective tier; the agent has exactly its user's rights) and a database
 * client acting as that user (`supabaseCaller`, `asCaller`: row policies and grants decide as
 * for the user's session); its calls count on the same rate limiter, per user. A call on the `http` paths has the session's role (`createSupabaseHandler`). Framework texts are the core package's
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
  GUEST_UID,
  JEV,
  rateLimitKey,
} from '@donotdev/core/server';
import type { CallerIdentity, RequestCaller } from '@donotdev/core/server';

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
import type { RunDeps } from '../../shared/ai/capabilities/run.js';
import { flattenMessages } from '../../shared/ai/capabilities/translate.js';
import type { Messages } from '../../shared/ai/capabilities/translate.js';
import { callJev } from '../../shared/ai/jev.js';
import { httpError } from '../../shared/errorHandling.js';
import { logger } from '../../shared/logger.js';
import { callerById } from '../auth/databaseRole.js';
import {
  bodyTooLarge,
  corsPreflight,
  createSupabaseHandler,
  getEnv,
  jsonResponse,
  rateLimitCaller,
  readJsonBody,
} from '../baseFunction.js';
import type { SupabaseHandlerContext } from '../baseFunction.js';
import { asCaller, GUEST_SESSION, verifyAccessToken } from '../caller.js';
import { createAdminClient } from '../serviceClient.js';
import { visitorSession } from '../visitor.js';
import type { VisitorOptions } from '../visitor.js';
import { checkRateLimitWithPostgres, isRateLimitBlocked } from '../utils/rateLimiter.js';
import { createPostgresAIStores } from './postgresStores.js';

/** Options of {@link createAIFunction}. */
export interface AIFunctionOptions {
  /** The app's AI (`defineAI`), on the Supabase handler context. */
  ai: AIRegistry<SupabaseHandlerContext>;
  /**
   * Site visitors (a chat widget on the tenants' sites): a call without a user session that
   * carries a site key runs as a visitor of the key's tenant (`dndev_visitor`), so the entity
   * capabilities read only that tenant's rows. See `VisitorOptions`.
   */
  visitors?: VisitorOptions;
  /** Jev client, injectable for tests. Default `callJev`. */
  call?: ChatRouteJev['call'];
  /**
   * The API's public address, when the app's host serves it under its own (e.g.
   * `https://shop.example/api`, rewritten to `<SUPABASE_URL>/functions/v1/ai`, or a tenant's
   * `ai/<tenantId>`): the server of `ai/openapi.json`, whose paths are then `/<capability>`.
   * Absent: the document names the function's own address.
   */
  api?: { server: string };
  /**
   * The MCP wrapper (`ai/mcp`). Absent: `ai/mcp` answers 404. `resource` is enough with the
   * project's Supabase Auth as the authorization server (its OAuth 2.1 server on).
   */
  mcp?: {
    /**
     * The public URL clients call (e.g. `https://shop.example/mcp`, rewritten by the app's host
     * to `<SUPABASE_URL>/functions/v1/ai/mcp`; a Next app's build writes those rewrites itself
     * when it finds this option): the protected-resource metadata's `resource`, its base in the
     * 401 `WWW-Authenticate` (`<resource>/.well-known/oauth-protected-resource`), and the
     * `resource` of `GET ai/agents`, which the site's llms.txt checks against its own URL.
     */
    resource: string;
    /** Authorization servers issuing agent tokens. Default: `[<SUPABASE_URL>/auth/v1]`. */
    authorizationServers?: readonly string[];
    /** The token check. Default: {@link supabaseAgentToken} (a Supabase Auth token). */
    verifyToken?: (token: string) => Promise<AgentToken | null>;
    /**
     * Open to agents without an account (e.g. a shop's customers): a request without a token runs
     * as a guest, on a tenant's server (`createTenantAIFunction`) as a visitor of that tenant,
     * counted per client IP at the guest limits. `when` and `can` decide what a guest may call.
     */
    guests?: boolean;
  };
}

/**
 * Verifies a token of the project's Supabase Auth locally (`verifyAccessToken`: signature
 * against the project's keys, issuer, audience, expiry; no call to Auth). The agent is the
 * token's `client_id` claim (OAuth 2.1 server tokens carry it); a session token without it is
 * the user's own (no agent). A revoked grant stops when its token expires.
 *
 * @param token - The bearer token
 * @returns The user and the agent, or null when the token is refused
 */
export async function supabaseAgentToken(token: string): Promise<AgentToken | null> {
  try {
    const { caller, clientId } = await verifyAccessToken(token);
    if (!caller.uid) return null;
    return { sub: caller.uid, clientId: clientId ?? null };
  } catch {
    return null;
  }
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

/**
 * The Jev client of the app's AI (the router's and the built-ins' questions), its key read per
 * call. Shared by the `ai` function and the admin function (an approved task's handler may ask
 * Jev).
 *
 * @param ai - The app's AI
 * @param call - The Jev call, injectable for tests; default `callJev`
 * @returns The client
 */
export function aiJev<P>(ai: AIRegistry<P>, call: ChatRouteJev['call'] = callJev): ChatRouteJev {
  return { call, apiKey: jevApiKey, model: ai.definition.jev.model };
}

/**
 * Who calls, as the capabilities read it: the app's `resolveCaller` when it has one, else the
 * session's account (`sub`; null for a guest). Shared by the `ai` function and the admin function.
 *
 * @param ai - The app's AI
 * @param ctx - The handler context `createSupabaseHandler` verified
 * @returns The caller
 */
export async function aiCaller(
  ai: AIRegistry<SupabaseHandlerContext>,
  ctx: SupabaseHandlerContext
): Promise<CallerIdentity> {
  return ai.definition.resolveCaller ? ai.definition.resolveCaller(ctx) : { sub: ctx.guest ? null : ctx.uid };
}

/**
 * What a run needs on Supabase (`RunDeps`): the Postgres stores of the app's bot, the handler
 * context as the platform, the framework texts, Jev, and the caller's counter on the framework's
 * rate limiter (per account, else client IP). Shared by the `ai` function and the admin function.
 *
 * @param ai - The app's AI
 * @param ctx - The handler context
 * @param jev - The Jev client ({@link aiJev})
 * @returns The run's dependencies
 */
export function aiRunDeps(
  ai: AIRegistry<SupabaseHandlerContext>,
  ctx: SupabaseHandlerContext,
  jev: ChatRouteJev
): RunDeps<SupabaseHandlerContext> {
  // the AI system tables (conversations, tasks, FAQ) and the counters: system module
  const supabaseAdmin = createAdminClient();
  return {
    stores: createPostgresAIStores(supabaseAdmin, ai.definition.bot),
    platform: ctx,
    frameworkTexts: aiFrameworkTexts,
    jev,
    spend: async (operation, limits) =>
      (
        await checkRateLimitWithPostgres(
          supabaseAdmin,
          rateLimitKey(operation, ctx.caller),
          ctx.guest ? limits.guest : limits.user
        )
      ).allowed,
  };
}

/** The JSON response of the core, with CORS. */
function write(response: AIHttpResponse): Response {
  return jsonResponse(response.body, response.status, response.headers);
}

/**
 * Creates the `ai` Edge Function: every endpoint of the app's AI behind one function (see the
 * file header). Needs the `ai_*` entities' SQL (`@donotdev/ai/entities`) and the framework server
 * SQL (limiter; `dn deploy` applies it), like every framework function. Secret: `TYPESAFE_API_KEY` (Jev, for `ai/route`).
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
  return serveAI(options, null);
}

/** A caller without a session, for the rate limits: its client IP. */
const clientOf = (req: Request): RequestCaller => ({ kind: 'guest', ip: getClientIp(req.headers) });

/** The visitors of one tenant: a site key of another tenant is an unknown key here. */
function visitorsOfTenant(visitors: VisitorOptions, tenantId: string): VisitorOptions {
  return {
    ...visitors,
    resolveSiteKey: async (siteKey, origin) => ((await visitors.resolveSiteKey(siteKey, origin)) === tenantId ? tenantId : null),
  };
}

/**
 * The `ai` function of one set of capabilities: the app's own ({@link createAIFunction}), or a
 * tenant's (`createTenantAIFunction`, served under `ai/<tenantId>`). Not exported by the package.
 *
 * @param options - The set's options
 * @param tenantId - The tenant the set belongs to, or null for the app's own
 * @returns The request handler, on paths without the tenant (`ai/<operation>`)
 */
export function serveAI(options: AIFunctionOptions, tenantId: string | null): (req: Request) => Promise<Response> {
  const { ai } = options;
  const basePath = tenantId === null ? AI_ROUTE.FUNCTION : `${AI_ROUTE.FUNCTION}/${tenantId}`;
  const visitors =
    options.visitors && tenantId !== null ? visitorsOfTenant(options.visitors, tenantId) : options.visitors;
  const jev = aiJev(ai, options.call);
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
      const limited = await rateLimitCaller(supabaseAdmin, operation, clientOf(req), AI_ROUTE.CHEAP_RATE_LIMIT);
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
          verifyToken: o.verifyToken ?? supabaseAgentToken,
          guests: o.guests ?? false,
          stores: createPostgresAIStores(supabaseAdmin, ai.definition.bot),
          frameworkTexts: aiFrameworkTexts,
          jev,
          allow: async (agent, operation, limit) => {
            const key = rateLimitKey(operation, agent ? { kind: 'user', uid: agent.sub } : clientOf(req));
            return (await checkRateLimitWithPostgres(supabaseAdmin, key, limit)).allowed;
          },
          // the agent has exactly its user's rights: the user read once per call (role, effective
          // tier), and its database client acts as that user (`asCaller`: the database decides);
          // the minted token keeps the agent's OAuth client (`client_id`: audit, attribution)
          platform: async (agent): Promise<SupabaseHandlerContext> => {
            if (!agent) {
              // no account: the tenant's public rows on a tenant's server, else the guest's
              const session = tenantId === null ? GUEST_SESSION : visitorSession(tenantId, crypto.randomUUID());
              const db = asCaller(session);
              return {
                uid: GUEST_UID,
                userRole: session.caller.role,
                guest: true,
                caller: clientOf(req),
                principal: session.caller,
                session,
                supabaseCaller: () => db,
                headers: req.headers,
              };
            }
            const user = await callerById(agent.sub, supabaseAdmin);
            const session = agent.clientId ? { ...user, clientId: agent.clientId } : user;
            const db = asCaller(session);
            return {
              uid: agent.sub,
              userRole: session.caller.role,
              guest: false,
              caller: { kind: 'user', uid: agent.sub },
              principal: session.caller,
              session,
              supabaseCaller: () => db,
              headers: req.headers,
            };
          },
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
          ...(options.api
            ? { serverUrl: options.api.server, basePath: '' }
            : { serverUrl: `${getEnv('SUPABASE_URL')}/functions/v1`, basePath }),
          mcpResource: options.mcp ? options.mcp.resource : null,
        })
      );

    let handler = handlers.get(op.name);
    if (!handler) {
      handler = createSupabaseHandler(
        op.operation,
        v.unknown(),
        async (body, ctx) => {
          const supabaseAdmin = createAdminClient();
          const response = await dispatchAI(
            ai,
            op,
            { headers: ctx.headers, body, identity: await aiCaller(ai, ctx) },
            {
              ...aiRunDeps(ai, ctx, jev),
              counters: {
                blocked: (operation) =>
                  isRateLimitBlocked(supabaseAdmin, rateLimitKey(operation, ctx.caller)),
                count: async (operation, limit) =>
                  (
                    await checkRateLimitWithPostgres(
                      supabaseAdmin,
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
        {
          rateLimit: op.limits.user,
          guests: { rateLimit: op.limits.guest },
          ...(visitors ? { visitors } : {}),
        }
      );
      handlers.set(op.name, handler);
    }
    return handler(req);
  };
}
