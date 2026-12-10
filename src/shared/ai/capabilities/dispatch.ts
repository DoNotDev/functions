// packages/functions/src/shared/ai/capabilities/dispatch.ts

/**
 * @fileoverview The `ai` function's paths, provider-free: one operation per path, then dispatch
 * @description One deployed function `ai`, one path per endpoint: `POST ai/list`, `ai/route`,
 * `ai/<capability>`; `GET ai/describe?language=` (the MCP-shaped tool catalogue) and
 * `GET ai/openapi.json`; `ai/mcp` (the MCP wrapper, its own auth: mcp.ts). An adapter does two
 * things with a request: {@link aiOperation} names the operation before any auth (unknown path
 * 404, wrong method 405; a browser capability is not a path), with its rate-limit operation id
 * (`ai-<name>`, each path its own counter) and limits ({@link aiLimits}); then
 * {@link describeAI} answers a GET (no caller), {@link dispatchAI} a POST once the adapter has
 * authenticated and rate-limited the caller its own way, `handleMcp` the MCP path, each with a
 * status and a JSON body.
 * Nothing here knows the provider: the request is `{ method, path, headers, body }`.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { AI_ROUTE, ERROR_CODES, IDEMPOTENCY_KEY_HEADER } from '@donotdev/core/server';
import type { CallerIdentity, RequestHeaderReader } from '@donotdev/core/server';

import { DoNotDevError, httpErrorOf } from '../../errorHandling.js';
import { readIdempotencyKey } from '../../idempotency/index.js';
import type { AIRegistry } from './define.js';
import { describeTools, toOpenApi } from './describe.js';
import { aiLimits } from './limits.js';
import type { AILimits } from './limits.js';
import { listFor } from './list.js';
import type { ListDeps } from './list.js';
import { routeText } from './route.js';
import type { RouteDeps } from './route.js';
import { aiError, AILanguageSchema, runCapability, textsFor } from './run.js';
import { AI_TEXT_FALLBACK } from './translate.js';

/** A request as any adapter reads it. `path` is what follows the function name (`list`, `describe?language=fr`). */
export interface AIHttpRequest {
  method: string;
  path: string;
  headers: RequestHeaderReader;
  /** Parsed JSON body (POST), or null. */
  body: unknown;
}

/** What the adapter writes: status, extra headers, JSON body (null: no body). */
export interface AIHttpResponse {
  status: number;
  headers?: Readonly<Record<string, string>>;
  body: unknown;
}


/**
 * One path of the `ai` function, named before auth: a GET of the catalogue, a POST endpoint
 * (with its rate-limit operation id `ai-<name>` and limits), or the MCP wrapper (`ai/mcp`, its
 * own auth: `handleMcp`).
 */
export type AIOperation =
  | { kind: 'get'; name: 'describe' | 'openapi'; query: URLSearchParams }
  | { kind: 'post'; name: string; operation: string; limits: AILimits }
  | { kind: 'mcp'; path: string };

/** The MCP wrapper's own path segment. */
export const AI_MCP_PATH = 'mcp';


/**
 * The path after the function's own segment in a request pathname (`/ai/list` or
 * `/functions/v1/ai/list` → `list`), query string kept.
 *
 * @param pathname - The request URL's pathname
 * @param search - The request URL's search (`?language=fr`), or ''
 * @returns The sub-path, '' when the request targets the function itself
 */
export function aiSubpath(pathname: string, search: string): string {
  const segments = pathname.split('/').filter(Boolean);
  const at = segments.indexOf(AI_ROUTE.FUNCTION);
  return `${at < 0 ? '' : segments.slice(at + 1).join('/')}${search}`;
}

function wrongMethod(allow: string): AIHttpResponse {
  return {
    status: 405,
    headers: { Allow: allow },
    body: { error: 'Method not allowed', code: 'method-not-allowed' },
  };
}

/**
 * Names the operation of a request before any auth.
 *
 * @param ai - The AI registry
 * @param method - HTTP method
 * @param path - The sub-path ({@link aiSubpath})
 * @returns The operation, or the error to answer (404 unknown path or a browser capability,
 *   405 wrong method)
 */
export function aiOperation<P>(
  ai: AIRegistry<P>,
  method: string,
  path: string
): AIOperation | AIHttpResponse {
  const url = new URL(path, 'http://ai.invalid/');
  const segment = decodeURIComponent(url.pathname.slice(1));
  if (segment === AI_MCP_PATH || segment.startsWith(`${AI_MCP_PATH}/`))
    return { kind: 'mcp', path: segment.slice(AI_MCP_PATH.length + 1) };
  if (segment === 'describe' || segment === 'openapi.json') {
    if (method !== 'GET') return wrongMethod('GET');
    return {
      kind: 'get',
      name: segment === 'describe' ? 'describe' : 'openapi',
      query: url.searchParams,
    };
  }
  if (segment !== 'list' && segment !== 'route') {
    const cap = ai.get(segment);
    if (!cap || cap.browser) return aiError(ERROR_CODES.NOT_FOUND, 'Unknown path');
  }
  if (method !== 'POST') return wrongMethod('POST');
  return { kind: 'post', name: segment, operation: `ai-${segment}`, limits: aiLimits(ai, segment) };
}

/**
 * Answers a GET path of the `ai` function (no caller: the catalogue): `describe` (the MCP-shaped
 * tools, disabled ones left out) or `openapi` (the OpenAPI 3.1 document), in `?language=`.
 *
 * @param ai - The AI registry
 * @param op - A GET operation ({@link aiOperation})
 * @param deps - Stores (published settings), framework texts, the base URL the `ai` function is
 *   served under (OpenAPI `servers`)
 * @returns Status and JSON body
 */
export async function describeAI<P>(
  ai: AIRegistry<P>,
  op: Extract<AIOperation, { kind: 'get' }>,
  deps: Pick<ListDeps<P>, 'stores' | 'frameworkTexts'> & { serverUrl: string }
): Promise<AIHttpResponse> {
  const language = v.safeParse(AILanguageSchema, op.query.get('language') ?? AI_TEXT_FALLBACK);
  if (!language.success) return aiError(ERROR_CODES.INVALID_ARGUMENT, 'Invalid language');
  const settings = await deps.stores.settings.published(ai.definition.bot);
  const texts = await textsFor(ai, language.output, settings, deps.frameworkTexts);
  return {
    status: 200,
    body:
      op.name === 'describe'
        ? { tools: describeTools(ai, null, texts, settings.disabled) }
        : toOpenApi(ai, { serverUrl: deps.serverUrl, texts }),
  };
}

/**
 * Answers a POST path of the `ai` function once the adapter has authenticated and rate-limited
 * the caller: `list`, `route`, or a capability call (key: the `Idempotency-Key` header, else
 * the body's `idempotencyKey`).
 *
 * @param ai - The AI registry
 * @param op - A POST operation ({@link aiOperation})
 * @param req - Headers, parsed JSON body, the caller
 * @param deps - Stores, adapter context, texts, Jev, counters
 * @returns Status and JSON body
 */
export async function dispatchAI<P>(
  ai: AIRegistry<P>,
  op: Extract<AIOperation, { kind: 'post' }>,
  req: { headers: RequestHeaderReader; body: unknown; identity: CallerIdentity },
  deps: RouteDeps<P>
): Promise<AIHttpResponse> {
  const { identity, body } = req;
  switch (op.name) {
    case 'list':
      return listFor(ai, body, identity, deps);
    case 'route':
      return routeText(ai, body, identity, deps);
    default: {
      let idempotencyKey: string | null;
      try {
        idempotencyKey = readIdempotencyKey(req.headers.get(IDEMPOTENCY_KEY_HEADER), body);
      } catch (error) {
        if (error instanceof DoNotDevError) return httpErrorOf(error);
        throw error;
      }
      return runCapability(ai, { name: op.name, body, idempotencyKey, identity }, deps);
    }
  }
}
