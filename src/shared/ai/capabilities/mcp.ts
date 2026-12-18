// packages/functions/src/shared/ai/capabilities/mcp.ts

/**
 * @fileoverview The MCP wrapper: capabilities as MCP tools, behind OAuth 2.1 resource-server rules
 * @description Hand-written JSON-RPC 2.0 over HTTP POST (MCP Streamable HTTP, JSON responses
 * only) at the path `ai/mcp` of the one `ai` function: `server/discover` (revision 2026-07-28: versions,
 * capabilities, identity in `_meta`, `instructions`), `initialize` (the handshake of the earlier revisions), `tools/list`,
 * `tools/call`; notifications get 202. A request naming its revision in
 * `_meta["io.modelcontextprotocol/protocolVersion"]` (2026-07-28: every request) gets
 * `UnsupportedProtocolVersionError` (-32022, HTTP 400) when this server does not speak it. Every authenticated request counts on the adapter's rate limiter. Every call goes
 * through `runCapability`, like the chatbot's. Authorization follows the MCP authorization spec:
 *   - no bearer token (unless the server is open to guests, `guests`: the caller is then a guest
 *     with a guest's rights and limits), or one `verifyToken` (the app's) rejects: 401 with
 *     `WWW-Authenticate: Bearer resource_metadata="<resource>/.well-known/oauth-protected-resource"`
 *     (RFC 9728 discovery; the metadata is served at that sub-path);
 *   - no audience check (RFC 8707): the token is valid when `verifyToken` accepts it. The
 *     authorization server is the app's own auth (the one that signs its users in), so a token
 *     it issued is a token for this app; that auth cannot name a resource in its tokens
 *     (Supabase Auth: `aud` is always `authenticated`);
 *   - the token never leaves the app (no passthrough to another service): the adapter may use it
 *     on the app's own database, which the same auth issued it for (Supabase: the handler
 *     context's `supabaseCaller`, so the user's RLS and GRANTs decide on this channel too);
 *   - caller = the user (`sub`), with the agent as actor (`act.sub` = the client id, RFC 8693)
 *     when the token names one. An agent has exactly the rights of its user: every `can:<p>`
 *     fact is the app's `can(p)` for that user; the token carries no scopes;
 *   - `tools/list` lists what this caller may call now: only what is offered on `mcp`
 *     (`offeredOn`; `tools/call` answers « Unknown tool » to the rest), none
 *     disabled, none whose `when` is false (a capability over tables: on every table);
 *   - every call runs on the `mcp` channel (`AIChannel`): an agent, whatever its token, so what
 *     only a person may do (settle an approval task, lower an approval mode) is refused, and the
 *     admin's test mode is never open here.
 * `server/discover` and `initialize` carry `instructions` (natural-language guidance, not the tools' descriptions):
 * one `<label>: <access>` line per signed-in, non-admin persona with an `access` text (how a person
 * gets that account), in the fallback language, absent when no persona has one; the same for every
 * caller, so the discover cache stays public.
 * The idempotency key of a writing tool is its `idempotencyKey` argument (or
 * `params._meta.idempotencyKey`); each call runs
 * in a new context, in the framework's fallback language (MCP carries none). Results keep the capability vocabulary (`resultType`, `structuredContent`,
 * `isError` + issues, `inputRequests`, `task`, `uploads` + `requestState`) plus the MCP `content` text block.
 * File arguments follow the files extension (`io.modelcontextprotocol/files`, declared in the
 * server's capabilities; `files.ts`): a tool's file fields carry `x-mcp-file`; a call with files
 * from a client that does not declare the extension (`_meta["io.modelcontextprotocol/clientCapabilities"]`)
 * gets -32021 (HTTP 400, the capability it lacks in `data`); the first call gets
 * `upload_required`, the client PUTs each file, then repeats the call with `params.requestState`;
 * a bad or expired state gets -32602. Token exchange
 * is not built: `verifyToken` is the app's (the Supabase adapter has a default).
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import {
  AI_FILES_EXTENSION,
  AI_LIMITS,
  AI_ROUTE,
  ERROR_CODES,
  getBearerToken,
  IDEMPOTENCY_KEY_FIELD,
} from '@donotdev/core/server';
import type {
  CallerIdentity,
  CapabilityResult,
  ServerRateLimitConfig,
} from '@donotdev/core/server';

import { agentInstructions } from './agents.js';
import { createFactResolver } from './caller.js';
import { fileRefsOf } from './files.js';
import { capabilityUnits, isOffered } from './define.js';
import type { AIRegistry } from './define.js';
import { describeTools } from './describe.js';
import type { McpTool } from './describe.js';
import { aiLimits } from './limits.js';
import type { AILimits } from './limits.js';
import type { AIHttpRequest, AIHttpResponse } from './dispatch.js';
import { aiError, runCapability, textsFor } from './run.js';
import type { CapabilityResponse, RunDeps } from './run.js';
import { settingsFor } from './stores.js';
import { AI_TEXT_FALLBACK } from './translate.js';
import { whenFacts } from './when.js';

/** The MCP revision this server speaks (resultType, input_required, Tasks vocabulary). */
export const MCP_PROTOCOL_VERSION = '2026-07-28';

/**
 * The revisions that open with `initialize` (2026-07-28 dropped that handshake), newest first:
 * `initialize` answers the client's own when it is one of them, else the newest, as their
 * lifecycle rules ask. Claiming `MCP_PROTOCOL_VERSION` there makes those clients disconnect.
 */
const HANDSHAKE_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;

/** Every revision this server answers: the current one (per-request `_meta`), then the handshake ones. */
const SUPPORTED_VERSIONS: readonly string[] = [MCP_PROTOCOL_VERSION, ...HANDSHAKE_VERSIONS];

/** The request `_meta` key naming the revision a 2026-07-28 client speaks (no handshake). */
const PROTOCOL_VERSION_META = 'io.modelcontextprotocol/protocolVersion';

/** The result `_meta` key of the server's identity (2026-07-28 `server/discover`). */
const SERVER_INFO_META = 'io.modelcontextprotocol/serverInfo';

/** How long a client may cache `server/discover` (`ttlMs`): its answer changes only with a deploy. */
const DISCOVER_TTL_MS = 3_600_000;

/** The request `_meta` key of what a 2026-07-28 client supports (extensions included). */
const CLIENT_CAPABILITIES_META = 'io.modelcontextprotocol/clientCapabilities';

/**
 * What the server offers (`initialize`, `server/discover`): tools, no list-changed notification,
 * file arguments uploaded first (`io.modelcontextprotocol/files`, `files.ts`).
 */
const SERVER_CAPABILITIES = {
  tools: { listChanged: false },
  extensions: { [AI_FILES_EXTENSION]: { upload: {} } },
} as const;

/** The revision a request names in `_meta`, when it names one (a handshake client does not). */
const RequestVersionSchema = v.object({ _meta: v.object({ [PROTOCOL_VERSION_META]: v.unknown() }) });

/** The `initialize` params read: the revision the client asks for. */
const InitializeParamsSchema = v.object({ protocolVersion: v.picklist(HANDSHAKE_VERSIONS) });

/**
 * A writing tool takes its idempotency key as an argument here: MCP clients send no
 * `params._meta.idempotencyKey`, and only what a tool's input schema asks for reaches the call,
 * so without it every write was refused. The key stays required (one per action, the same one
 * on a retry); a client that does send `_meta.idempotencyKey` wins.
 */
const KEY_SCHEMA = {
  type: 'string',
  minLength: 1,
  maxLength: AI_LIMITS.KEY_MAX,
  pattern: '^[\\x21-\\x7E]+$',
  description:
    'A new unique id (e.g. a UUID) for each action. Send the same one again only to retry that same action: it is then not done twice.',
} as const;

/** A writing tool's input schema with the key argument. */
function withKey(tool: McpTool): McpTool {
  if (tool.annotations.readOnlyHint) return tool;
  const schema = tool.inputSchema as { properties?: object; required?: readonly string[] };
  return {
    ...tool,
    inputSchema: {
      ...schema,
      properties: { ...schema.properties, [IDEMPOTENCY_KEY_FIELD]: KEY_SCHEMA },
      required: [...(schema.required ?? []), IDEMPOTENCY_KEY_FIELD],
    },
  };
}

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
  /**
   * The adapter's request context of an agent call, built once per request by the method that
   * needs it (`tools/list`, `tools/call`), after the rate limit: it may read the user (their role).
   * `null`: a guest (`guests`).
   */
  platform: (agent: AgentToken | null) => P | Promise<P>;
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
   * The server is open to guests: a request without a token runs as a guest (`sub` null), with
   * what `when` and `can` give a guest. A token, when sent, must still be valid.
   */
  guests?: boolean;
  /**
   * The adapter's rate limiter, per the agent's user (`agent.sub`; `null`: a guest, per client
   * IP): counts one call of
   * `operation`, false over `limit`. A tool call counts on its capability's counter (`ai-<name>`, the same limit as the
   * chatbot path); `server/discover`, `initialize` and `tools/list` on `ai-mcp`.
   */
  allow: (agent: AgentToken | null, operation: string, limit: ServerRateLimitConfig) => Promise<boolean>;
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
  /** The `upload_required` answer's state, once the files are uploaded (`files.ts`). */
  requestState: v.optional(v.string()),
  _meta: v.optional(
    v.object({
      idempotencyKey: v.optional(v.string()),
      [CLIENT_CAPABILITIES_META]: v.optional(
        v.object({ extensions: v.optional(v.record(v.string(), v.unknown())) })
      ),
    })
  ),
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
  headers?: Readonly<Record<string, string>>,
  data?: unknown
): AIHttpResponse => ({
  status,
  ...(headers ? { headers } : {}),
  body: { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } },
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
        : result.resultType === 'upload_required'
          ? result.uploads.map((upload) => upload.fileId)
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
        resource_name: ai.definition.name ?? ai.definition.bot,
      },
    };
  }
  if (req.path !== '') return aiError(ERROR_CODES.NOT_FOUND, 'Not found');
  // no server-sent event stream is offered: GET (and DELETE of a session) are not allowed
  if (req.method !== 'POST') return { status: 405, headers: { Allow: 'POST' }, body: null };

  const token = getBearerToken(req.headers);
  if (!token && !o.guests)
    return { status: 401, headers: challenge(), body: { error: 'Bearer token required', code: 'invalid_token' } };
  const agent = token ? await o.verifyToken(token) : null;
  if (token && !agent)
    return {
      status: 401,
      headers: challenge('error="invalid_token", '),
      body: { error: 'Invalid token', code: 'invalid_token' },
    };

  const parsed = v.safeParse(JsonRpcRequestSchema, req.body);
  if (!parsed.success) return rpcError(null, -32600, 'Invalid Request', 400);
  const { id, method, params } = parsed.output;
  if (id === undefined) return { status: 202, body: null };
  const versionMeta = v.safeParse(RequestVersionSchema, params);
  const requested = versionMeta.success ? versionMeta.output._meta[PROTOCOL_VERSION_META] : undefined;
  if (requested !== undefined && !SUPPORTED_VERSIONS.some((version) => version === requested))
    return {
      status: 400,
      body: {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32022,
          message: 'Unsupported protocol version',
          data: { supported: SUPPORTED_VERSIONS, requested: String(requested) },
        },
      },
    };

  const identity: CallerIdentity = {
    sub: agent?.sub ?? null,
    ...(agent?.clientId ? { act: { sub: agent.clientId } } : {}),
  };
  const language = AI_TEXT_FALLBACK;
  const limitOf = (limits: AILimits) => (agent ? limits.user : limits.guest);
  const limited = () => rpcError(id, -32000, 'Rate limit exceeded', 429);
  if (method !== 'tools/call' && !(await o.allow(agent, 'ai-mcp', AI_ROUTE.CHEAP_RATE_LIMIT)))
    return limited();

  const serverInfo = { name: ai.definition.name ?? ai.definition.bot, version: '1' };
  // the same answer for every caller: the accounts an agent may act for and how a person gets each
  const instructions = async () => {
    const settings = await settingsFor(o.stores, ai.definition.bot, false);
    const text = agentInstructions(ai, await textsFor(ai, language, settings, o.frameworkTexts));
    return text === undefined ? {} : { instructions: text };
  };
  switch (method) {
    case 'server/discover':
      return rpcResult(id, {
        resultType: 'complete',
        supportedVersions: SUPPORTED_VERSIONS,
        capabilities: SERVER_CAPABILITIES,
        // the same answer for every caller: shared caches may keep it
        ttlMs: DISCOVER_TTL_MS,
        cacheScope: 'public',
        ...(await instructions()),
        _meta: { [SERVER_INFO_META]: serverInfo },
      });
    case 'initialize': {
      const asked = v.safeParse(InitializeParamsSchema, params);
      return rpcResult(id, {
        protocolVersion: asked.success ? asked.output.protocolVersion : HANDSHAKE_VERSIONS[0],
        capabilities: SERVER_CAPABILITIES,
        serverInfo,
        ...(await instructions()),
      });
    }
    case 'tools/list': {
      const settings = await settingsFor(o.stores, ai.definition.bot, false);
      const facts = createFactResolver(ai, identity, await o.platform(agent));
      const named = new Set<string>();
      for (const cap of ai.capabilities)
        for (const when of [cap.spec.when, ...Object.values(cap.spec.tables ?? {}).map((t) => t.when)])
          if (when) whenFacts(when, named);
      await facts.resolve(named);
      const texts = await textsFor(ai, language, settings, o.frameworkTexts);
      return rpcResult(id, { resultType: 'complete', tools: describeTools(ai, facts.caller(), texts, 'mcp', settings.disabled).map(withKey) });
    }
    case 'tools/call': {
      const call = v.safeParse(ToolCallParamsSchema, params);
      if (!call.success) return rpcError(id, -32602, 'Invalid params');
      const { name, arguments: args, requestState, _meta: meta } = call.output;
      const cap = ai.get(name);
      if (!cap || !capabilityUnits(cap).some((unit) => isOffered(unit, ['mcp']))) return rpcError(id, -32602, `Unknown tool: ${name}`);
      // files go up before the call runs: a client that cannot upload them gets -32021
      const sendsFiles = cap.spec.files !== undefined && fileRefsOf(cap.spec.files.fields, args ?? {}).length > 0;
      if (sendsFiles && !meta?.[CLIENT_CAPABILITIES_META]?.extensions?.[AI_FILES_EXTENSION])
        return rpcError(id, -32021, 'Missing required client capability', 400, undefined, {
          requiredCapabilities: { extensions: { [AI_FILES_EXTENSION]: { upload: {} } } },
        });
      if (!(await o.allow(agent, `ai-${name}`, limitOf(aiLimits(ai, name))))) return limited();

      // a writing tool's key argument is the envelope's, never the capability's input
      const writing = !cap.spec.annotations.readOnlyHint;
      const { [IDEMPOTENCY_KEY_FIELD]: keyArgument, ...rest } = args ?? {};
      const input = writing ? rest : (args ?? {});
      const key = meta?.idempotencyKey ?? (writing && typeof keyArgument === 'string' ? keyArgument : null);

      const contextId = await o.stores.contexts.open(identity, null);
      const response = await runCapability(
        ai,
        {
          name,
          body: { contextId, language, arguments: input, ...(requestState !== undefined ? { requestState } : {}) },
          idempotencyKey: key,
          identity,
          channel: 'mcp',
        },
        { ...o, platform: await o.platform(agent), spend: (operation, limits) => o.allow(agent, operation, limitOf(limits)) }
      );
      if (response.status === 400 || response.status === 404)
        return rpcError(id, -32602, response.body.error);
      return rpcResult(id, toolResult(response));
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}
