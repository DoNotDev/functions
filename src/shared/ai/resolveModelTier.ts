// packages/functions/src/shared/ai/resolveModelTier.ts

/**
 * @fileoverview AI Model Tier Resolver
 * @description Resolves the model ID for a given tier from the app's tier map, with optional env overrides.
 * Resolution: per-function env → per-tier env → app tier map → throw. The framework ships no model id.
 * Cross-runtime: Deno (edge functions) + Node (Vercel/Firebase).
 *
 * @version 0.2.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

import type { AITierId, AITierModels } from '@donotdev/core/server';
import { getDenoEnv } from '../denoEnv.js';

// =============================================================================
// Env helper (Deno + Node cross-runtime)
// =============================================================================

function getEnv(name: string): string | undefined {
  if (typeof globalThis !== 'undefined' && 'Deno' in globalThis) {
    return getDenoEnv()?.get(name);
  }
  return typeof process !== 'undefined' ? process.env[name] : undefined;
}

// =============================================================================
// Resolver
// =============================================================================

/**
 * Resolve the AI model ID for a given tier.
 *
 * Resolution chain (first non-empty wins):
 * 1. `AI_MODEL_<FUNCTION_NAME>` env var (optional per-function override)
 * 2. `AI_TIER_<TIER>` env var (optional per-tier override)
 * 3. `models[tier]`: the app's own tier map (model ids are configuration, not secrets)
 * 4. Throw: the framework ships no model id
 *
 * @param models - The app-owned tier to model map
 * @param tier - The tier ID ('fast', 'standard', 'premium')
 * @param functionName - Optional function name for per-function env var lookup
 * @returns The resolved model ID string
 * @throws Error naming the tier when no override is set and `models` has no entry for it
 * @example
 * // app.ts (app code, data only)
 * export const AI_CONFIG = { tiers: { fast: 'my-fast-model', standard: 'my-standard-model' } } as const satisfies AIAppConfig;
 * // in an edge function
 * const model = resolveModelForTier(AI_CONFIG.tiers, 'fast', 'sophie_hint');
 */
export function resolveModelForTier(
  models: AITierModels,
  tier: AITierId,
  functionName?: string
): string {
  // 1. Per-function env override: AI_MODEL_BRAINSTORM, AI_MODEL_SPEC_CHAT, etc.
  if (functionName) {
    const perFn = getEnv(`AI_MODEL_${functionName.toUpperCase()}`);
    if (perFn) return perFn;
  }

  // 2. Per-tier env override: AI_TIER_FAST, AI_TIER_STANDARD, AI_TIER_PREMIUM
  const perTier = getEnv(`AI_TIER_${tier.toUpperCase()}`);
  if (perTier) return perTier;

  // 3. The app's tier map
  const mapped = models[tier];
  if (mapped) return mapped;

  // 4. No default: fail loud
  throw new Error(
    `No AI model configured for tier '${tier}'. Add '${tier}' to the app's tier model map (AITierModels).`
  );
}
