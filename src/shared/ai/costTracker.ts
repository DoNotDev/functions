// packages/functions/src/shared/ai/costTracker.ts

/**
 * @fileoverview Server-Side Cost Calculator
 * @description Calculate per-request AI costs from the app's price table (the framework ships none).
 * Cost records are written async by platform wrappers (Supabase, Vercel, Firebase).
 *
 * @version 0.2.0
 * @since 0.1.0
 * @author AMBROISE PARK Consulting
 */

import type {
  AICostResult,
  AIModelPricingTable,
  AIUsage,
} from '@donotdev/core/server';
import { DEFAULT_AI_MARKUP } from '@donotdev/core/server';

/**
 * Calculate cost from token usage for a given model.
 *
 * @param usage - Token usage counts
 * @param model - Model ID (must exist in `pricing`)
 * @param pricing - The app's price table (USD per 1M tokens)
 * @param markup - Markup multiplier (default: 4.0)
 * @returns Cost breakdown with provider and billed amounts
 * @throws Error if model is not in the pricing table
 */
export function calculateCost(
  usage: AIUsage,
  model: string,
  pricing: AIModelPricingTable,
  markup: number = DEFAULT_AI_MARKUP
): AICostResult {
  const modelPricing = pricing[model];
  if (!modelPricing) {
    throw new Error(
      `No pricing for model '${model}'. Add it to the app's pricing config.`
    );
  }

  const promptCost =
    (usage.promptTokens / 1_000_000) * modelPricing.promptPer1M;
  const completionCost =
    (usage.completionTokens / 1_000_000) * modelPricing.completionPer1M;
  const providerCost = promptCost + completionCost;

  return {
    providerCost,
    billedCost: providerCost * markup,
    markup,
    breakdown: {
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      promptCost,
      completionCost,
    },
  };
}
