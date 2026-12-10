// packages/functions/src/shared/ai/capabilities/limits.ts

/**
 * @fileoverview Rate limits of the `ai` endpoints
 * @description The limits of each POST path (`list`, `route`, a capability), the same for its MCP
 * call. Its own module: `run` (typed texts spend the `route` budget), `dispatch`, `mcp` and the
 * built-ins read it without importing each other.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import { AI_ROUTE } from '@donotdev/core/server';
import type { ServerRateLimitConfig as RateLimitConfig } from '@donotdev/core/server';

import type { AIRegistry } from './define.js';

/** Limits of a signed-in caller (per account) and of a guest (per client IP). */
export interface AILimits {
  user: RateLimitConfig;
  guest: RateLimitConfig;
}

const CHEAP: AILimits = {
  user: AI_ROUTE.CHEAP_RATE_LIMIT,
  guest: AI_ROUTE.CHEAP_RATE_LIMIT,
};

/** The limits of `route`, and of every capability that calls Jev or a model (faq, answer, search). */
export const ROUTE_LIMITS: AILimits = {
  user: AI_ROUTE.RATE_LIMIT,
  guest: AI_ROUTE.GUEST_RATE_LIMIT,
};

/**
 * The limits of a POST endpoint: the app's `rateLimits[<name>]`, else the capability's own
 * (`rateLimits` of its definition), else `AI_ROUTE`'s for `route` and
 * `AI_ROUTE.CHEAP_RATE_LIMIT` for every other one. The same limits apply to a capability
 * called through MCP.
 *
 * @param ai - The AI registry
 * @param name - `list`, `route` or a capability
 * @returns The limits
 */
export function aiLimits<P>(ai: AIRegistry<P>, name: string): AILimits {
  return (
    ai.definition.rateLimits?.[name] ??
    ai.get(name)?.spec.rateLimits ??
    (name === 'route' ? ROUTE_LIMITS : CHEAP)
  );
}
