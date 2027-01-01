/**
 * @fileoverview The `ai` and `ai-admin` functions of an app serving one bot per tenant
 * @description One deployed function for every tenant, the tenant named in the path:
 * `ai/<tenantId>/<operation>` and `ai-admin/<tenantId>/<operation>`. The app gives the tenant's
 * options (its `defineAI`, whose `bot` is the tenant's id), and the request goes on as on an app
 * with one bot (`createAIFunction` / `createAIAdminFunction`), the tenant taken off the path.
 *
 * - **Unknown tenant:** 404, before anything runs.
 * - **Visitors:** a site key is accepted on its own tenant's paths only.
 * - **Admin function:** the app's admins, and the tenant's members (`dndev_memberships`): role
 *   `user` reviews the bot, role `admin` also changes and publishes its
 *   wording (`botTextsSave`, `botTextsPublish`); publishing or restoring the whole settings is the app's
 *   super role's alone.
 * - **MCP:** each tenant's options name its own `mcp.resource` (e.g. the tenant's address,
 *   rewritten by the app's host to `ai/<tenantId>/mcp`).
 *
 * @version 0.1.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

import { AI_ADMIN_FUNCTION, AI_ROUTE, ERROR_CODES } from '@donotdev/core/server';

import type { AIRegistry } from '../../shared/ai/capabilities/define.js';
import { httpError } from '../../shared/errorHandling.js';
import { corsPreflight, jsonResponse } from '../baseFunction.js';
import type { SupabaseHandlerContext } from '../baseFunction.js';
import { serveAIAdmin } from './createAIAdminFunction.js';
import type { AIAdminFunctionOptions } from './createAIAdminFunction.js';
import { serveAI } from './createAIFunction.js';
import type { AIFunctionOptions } from './createAIFunction.js';

type Serve = (req: Request) => Promise<Response>;

/** A tenant's id in a path: a UUID or a short identifier, never decoded. */
const TENANT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Serves `<fn>/<tenantId>/<rest>` with the tenant's own handler, which reads `<fn>/<rest>`.
 * One handler per options object, so the app's resolver returns the same object for a tenant.
 */
function byTenant<O extends { ai: AIRegistry<SupabaseHandlerContext> }>(
  fn: string,
  methods: string,
  resolve: (tenantId: string) => O | null,
  serve: (options: O, tenantId: string) => Serve
): Serve {
  const served = new WeakMap<O, Serve>();
  return async (req) => {
    if (req.method === 'OPTIONS') return corsPreflight(methods);
    const url = new URL(req.url);
    const segments = url.pathname.split('/');
    const at = segments.indexOf(fn) + 1;
    const tenantId = at > 0 ? segments[at] : undefined;
    const options = tenantId !== undefined && TENANT_ID.test(tenantId) ? resolve(tenantId) : null;
    if (tenantId === undefined || options === null) {
      const unknown = httpError(ERROR_CODES.NOT_FOUND, 'Unknown path');
      return jsonResponse(unknown.body, unknown.status);
    }
    const { bot } = options.ai.definition;
    if (bot !== tenantId) throw new Error(`[${fn}] Tenant "${tenantId}" got the AI of bot "${bot}"`);
    let handler = served.get(options);
    if (!handler) {
      handler = serve(options, tenantId);
      served.set(options, handler);
    }
    url.pathname = segments.filter((_, i) => i !== at).join('/');
    return handler(new Request(url, req));
  };
}

/**
 * Creates the `ai` Edge Function of an app with one bot per tenant: `ai/<tenantId>/<operation>`,
 * every operation of {@link createAIFunction}.
 *
 * @param resolve - The tenant's options, or null for an unknown tenant. Called on every request
 *   before any rate limit: a lookup in memory, the same object for the same tenant
 * @returns `(req: Request) => Promise<Response>` for `Deno.serve`
 *
 * @example
 * ```typescript
 * // supabase/functions/ai/index.ts
 * import { createTenantAIFunction } from '@donotdev/functions/supabase';
 * import { tenants } from '../_shared/tenants.ts';
 *
 * Deno.serve(createTenantAIFunction((tenantId) => tenants.get(tenantId) ?? null));
 * ```
 */
export function createTenantAIFunction(resolve: (tenantId: string) => AIFunctionOptions | null): Serve {
  return byTenant(AI_ROUTE.FUNCTION, 'GET, POST, OPTIONS', resolve, serveAI);
}

/**
 * Creates the `ai-admin` Edge Function of an app with one bot per tenant:
 * `ai-admin/<tenantId>/<operation>`, every operation of {@link createAIAdminFunction}, for the
 * app's admins and the tenant's members (the operations of the super role stay its own). Needs the membership entity (`dndev_memberships`).
 *
 * @param resolve - The tenant's options, or null for an unknown tenant (as
 *   {@link createTenantAIFunction})
 * @returns `(req: Request) => Promise<Response>` for `Deno.serve`
 *
 * @example
 * ```typescript
 * // supabase/functions/ai-admin/index.ts
 * Deno.serve(createTenantAIAdminFunction((tenantId) => tenants.get(tenantId) ?? null));
 * ```
 */
export function createTenantAIAdminFunction(resolve: (tenantId: string) => AIAdminFunctionOptions | null): Serve {
  return byTenant(AI_ADMIN_FUNCTION, 'POST, OPTIONS', resolve, serveAIAdmin);
}
