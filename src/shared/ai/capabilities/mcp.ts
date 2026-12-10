// packages/functions/src/shared/ai/capabilities/mcp.ts

/**
 * @fileoverview The MCP wrapper: capabilities as MCP tools, behind OAuth 2.1 resource-server rules
 * @description Hand-written JSON-RPC 2.0 over HTTP POST (MCP Streamable HTTP, JSON responses
 * only) at the path `ai/mcp` of the one `ai` function: `initialize`, `tools/list`, `tools/call`;
 * notifications get 202. Every authenticated request counts on the adapter's rate limiter. Every call goes
 * through `runCapability`, like the chatbot's. Authorization follows the MCP authorization spec:
 *   - no bearer token, or one `verifyToken` (the app's) rejects: 401 with
 *     `WWW-Authenticate: Bearer resource_metadata="<resource>/.well-known/oauth-protected-resource"`
 *     (RFC 9728 discovery; the metadata is served at that sub-path);
 *   - no audience check (RFC 8707): the token is valid when `verifyToken` accepts it. The
 *     authorization server is the app's own auth (the one that signs its users in), so a token
 *     it issued is a token for this app; that auth cannot name a resource in its tokens
 *     (Supabase Auth: `aud` is always `authenticated`);
 *   - the token is never forwarded (no passthrough);
 *   - caller = the user (`sub`), with the agent as actor (`act.sub` = the client id, RFC 8693)
 *     when the token names one. An agent has exactly the rights of its user: every `can:<p>`
 *     fact is the app's `can(p)` for that user; the token carries no scopes;
 *   - `tools/list` lists what this caller may call now: no browser capability, none disabled,
 *     none whose `when` is false.
 * The idempotency key of a writing tool travels in `params._meta.idempotencyKey`; each call runs
 * in a new context, in the framework's fallback language (MCP carries none). Results keep the capability vocabulary (`resultType`, `structuredContent`,
 * `isError` + issues, `inputRequests`, `task`) plus the MCP `content` text block. Token exchange
 * is not built: `verifyToken` is the app's (the Supabase adapter has a default).
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { AI_ROUTE, ERROR_CODES, getBearerToken } from '@donotdev/core/server';
import type {
  CallerIdentity,
  CapabilityResult,
  ServerRateLimitConfig,
} from '@donotdev/core/server';

import { createFactResolver } from './caller.js';
import type { AIRegistry } from './define.js';
import { describeTools } from './describe.js';
import { aiLimits } from './limits.js';
import type { AIHttpRequest, AIHttpResponse } from './dispatch.js';
import { aiError, runCapability, textsFor } from './run.js';
import type { CapabilityResponse, RunDeps } from './run.js';
import { AI_TEXT_FALLBACK } from './translate.js';
import { whenFacts } from './when.js';

/** The MCP revision this server speaks (resultType, input_required, Tasks vocabulary). */
export const MCP_PROTOCOL_VERSION = '2026-07-28';

/** Sub-path of the protected-resource metadata (RFC 9728), under the resource URL. */
export const MCP_RESOURCE_METADATA_PATH = '.well-known/oauth-protected-resource';

/**
 * A bearer token the app verified: the user, and the agent (OAuth client) it was issued to;
 * `clientId` null for the user's own session token (no agent: the user calls themself).
 */
export interface AgentToken {
  sub: string;
  clientId: string | null;
}

/**
 * What the MCP wrapper needs: the AI, this resource, the app's token check, run deps. `platform`
 * is built from the verified token: the adapter's request context of an agent call.
 */
export interface McpOptions<P> extends Omit<RunDeps<P>, 'platform' | 'spend'> {
  platform: (agent: AgentToken) => P;
  ai: AIRegistry<P>;
  /**
   * This MCP endpoint's public URL, the one clients call: the `resource` of the metadata and its
   * base (`<resource>/.well-known/oauth-protected-resource`).
   */
  resource: string;
  /** Authorization servers that issue tokens for this resource (metadata). */
  authorizationServers: readonly string[];
  /** Verifies a bearer token (signature, expiry, session) and reads it; null when invalid. */
  verifyToken: (token: string) => Promise<AgentToken | null>;
  /**
   * The adapter's rate limiter, per the agent's user (`agent.sub`): counts one call of
   * `operation`, false over `limit`. A tool call counts on its capability's counter (`ai-<name>`, the same limit as the
   * chatbot path); `initialize` and `tools/list` on `ai-mcp`.
   */
  allow: (agent: AgentToken, operation: string, limit: ServerRateLimitConfig) => Promise<boolean>;
}

const JsonRpcRequestSchema = v.object({
  jsonrpc: v.literal('2.0'),
  id: v.optional(v.union([v.string(), v.number()])),
  method: v.string(),
  params: v.optional(v.record(v.string(), v.unknown())),
});

const ToolCallParamsSchema = v.object({
  name: v.string(),
  arguments: v.optional(v.record(v.string(), v.unknown())),
  _meta: v.optional(v.object({ idempotencyKey: v.optional(v.string()) })),
});

type RpcId = string | number | null;

const rpcResult = (id: RpcId, result: unknown): AIHttpResponse => ({
  status: 200,
  body: { jsonrpc: '2.0', id, result },
});

const rpcError = (
  id: RpcId,
  code: number,
  message: string,
  status = 200,
  headers?: Readonly<Record<string, string>>
): AIHttpResponse => ({
  status,
  ...(headers ? { headers } : {}),
  body: { jsonrpc: '2.0', id, error: { code, message } },
});

/**
 * The MCP form of a capability response: the result with its `content` text block, or the error
 * as a tool error (`isError`).
 */
function toolResult(response: CapabilityResponse): Record<string, unknown> {
  if (response.status !== 200)
    return {
      resultType: 'complete',
      isError: true,
      issues: [{ message: response.body.error }],
      content: [{ type: 'text', text: response.body.error }],
    };
  const result: CapabilityResult = response.body;
  const payload =
    result.resultType === 'task'
      ? result.task
      : result.resultType === 'input_required'
        ? result.inputRequests
        : 'isError' in result
          ? result.issues
          : result.structuredContent;
  return { ...result, content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

/**
 * Answers one request to the MCP endpoint (see the file header for the rules).
 *
 * @param req - Method, sub-path ('' for the endpoint), headers, parsed JSON body
 * @param o - The AI, this resource, the app's token check and user lookup, stores and texts
 * @returns Status, headers and JSON body (null: no body)
 */
export async function handleMcp<P>(req: AIHttpRequest, o: McpOptions<P>): Promise<AIHttpResponse> {
  const { ai } = o;
  const metadataUrl = `${o.resource.replace(/\/$/, '')}/${MCP_RESOURCE_METADATA_PATH}`;
  const challenge = (extra = '') => ({
    'WWW-Authenticate': `Bearer ${extra}resource_metadata="${metadataUrl}"`,
  });

  if (req.path === MCP_RESOURCE_METADATA_PATH) {
    if (req.method !== 'GET') return { status: 405, headers: { Allow: 'GET' }, body: null };
    return {
      status: 200,
      body: {
        resource: o.resource,
        authorization_servers: o.authorizationServers,
        bearer_methods_supported: ['header'],
        resource_name: ai.definition.bot,
      },
    };
  }
  if (req.path !== '') return aiError(ERROR_CODES.NOT_FOUND, 'Not found');
  // no server-sent event stream is offered: GET (and DELETE of a session) are not allowed
  if (req.method !== 'POST') return { status: 405, headers: { Allow: 'POST' }, body: null };

  const token = getBearerToken(req.headers);
  if (!token)
    return { status: 401, headers: challenge(), body: { error: 'Bearer token required', code: 'invalid_token' } };
  const agent = await o.verifyToken(token);
  if (!agent)
    return {
      status: 401,
      headers: challenge('error="invalid_token", '),
      body: { error: 'Invalid token', code: 'invalid_token' },
    };

  const parsed = v.safeParse(JsonRpcRequestSchema, req.body);
  if (!parsed.success) return rpcError(null, -32600, 'Invalid Request', 400);
  const { id, method, params } = parsed.output;
  if (id === undefined) return { status: 202, body: null };

  const platform = o.platform(agent);
  const identity: CallerIdentity = {
    sub: agent.sub,
    ...(agent.clientId ? { act: { sub: agent.clientId } } : {}),
  };
  const language = AI_TEXT_FALLBACK;
  const limited = () => rpcError(id, -32000, 'Rate limit exceeded', 429);
  if (method !== 'tools/call' && !(await o.allow(agent, 'ai-mcp', AI_ROUTE.CHEAP_RATE_LIMIT)))
    return limited();

  switch (method) {
    case 'initialize':
      return rpcResult(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: ai.definition.bot, version: '1' },
      });
    case 'tools/list': {
      const settings = await o.stores.settings.published(ai.definition.bot);
      const facts = createFactResolver(ai, identity, platform);
      const named = new Set<string>();
      for (const cap of ai.capabilities) if (cap.spec.when) whenFacts(cap.spec.when, named);
      await facts.resolve(named);
      const texts = await textsFor(ai, language, settings, o.frameworkTexts);
      return rpcResult(id, { tools: describeTools(ai, facts.caller(), texts, settings.disabled) });
    }
    case 'tools/call': {
      const call = v.safeParse(ToolCallParamsSchema, params);
      if (!call.success) return rpcError(id, -32602, 'Invalid params');
      const { name, arguments: args, _meta: meta } = call.output;
      const cap = ai.get(name);
      if (!cap || cap.browser) return rpcError(id, -32602, `Unknown tool: ${name}`);
      if (!(await o.allow(agent, `ai-${name}`, aiLimits(ai, name).user))) return limited();

      const contextId = await o.stores.contexts.open(identity, null);
      const response = await runCapability(
        ai,
        {
          name,
          body: { contextId, language, arguments: args ?? {} },
          idempotencyKey: meta?.idempotencyKey ?? null,
          identity,
        },
        { ...o, platform, spend: (operation, limits) => o.allow(agent, operation, limits.user) }
      );
      if (response.status === 400 || response.status === 404)
        return rpcError(id, -32602, response.body.error);
      return rpcResult(id, toolResult(response));
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}
