import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resolveModelForTier } from '../resolveModelTier';

const KEYS = ['AI_MODEL_BRAINSTORM', 'AI_TIER_FAST', 'AI_TIER_STANDARD'];
const MODELS = { fast: 'map-fast', standard: 'map-standard' } as const;

describe('resolveModelForTier', () => {
  beforeEach(() => {
    for (const k of KEYS) delete process.env[k];
  });

  afterEach(() => {
    for (const k of KEYS) delete process.env[k];
  });

  it('uses the app tier map when no env is set', () => {
    expect(resolveModelForTier(MODELS, 'fast', 'brainstorm')).toBe('map-fast');
    expect(resolveModelForTier(MODELS, 'standard')).toBe('map-standard');
  });

  it('throws naming the tier when the map has no entry', () => {
    expect(() => resolveModelForTier(MODELS, 'premium', 'brainstorm')).toThrow(
      /tier 'premium'.*tier model map/
    );
  });

  it('AI_TIER_<TIER> overrides the map', () => {
    process.env.AI_TIER_FAST = 'fixture-fast';
    expect(resolveModelForTier(MODELS, 'fast', 'brainstorm')).toBe(
      'fixture-fast'
    );
  });

  it('AI_MODEL_<FN> overrides AI_TIER_<TIER> and the map', () => {
    process.env.AI_TIER_STANDARD = 'fixture-tier';
    process.env.AI_MODEL_BRAINSTORM = 'fixture-fn';
    expect(resolveModelForTier(MODELS, 'standard', 'brainstorm')).toBe(
      'fixture-fn'
    );
  });
});
