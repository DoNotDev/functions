import { describe, it, expect } from 'vitest';

import type { AIModelPricingTable } from '@donotdev/core/server';

import { calculateCost } from '../costTracker';

/**
 * Test fixture price table (USD per 1M tokens). Ids and prices are arbitrary
 * test data: the framework ships no model ids and no prices.
 */
const PRICING: AIModelPricingTable = {
  'claude-opus-5-5': {
    promptPer1M: 4.0,
    completionPer1M: 20.0,
    currency: 'usd',
  },
  'claude-sonnet-5-5': {
    promptPer1M: 2.0,
    completionPer1M: 10.0,
    currency: 'usd',
  },
  'claude-haiku-5-5': {
    promptPer1M: 0.1,
    completionPer1M: 0.5,
    currency: 'usd',
  },
  'gpt-4o': { promptPer1M: 2.5, completionPer1M: 10.0, currency: 'usd' },
  'gpt-4o-mini': { promptPer1M: 0.15, completionPer1M: 0.6, currency: 'usd' },
  'gpt-4.1': { promptPer1M: 2.0, completionPer1M: 8.0, currency: 'usd' },
  'gpt-4.1-mini': { promptPer1M: 0.4, completionPer1M: 1.6, currency: 'usd' },
  'o3-mini': { promptPer1M: 1.1, completionPer1M: 4.4, currency: 'usd' },
  'gemini-2.0-flash': {
    promptPer1M: 0.1,
    completionPer1M: 0.4,
    currency: 'usd',
  },
  'gemini-2.5-pro': {
    promptPer1M: 1.25,
    completionPer1M: 10.0,
    currency: 'usd',
  },
  'gemini-2.5-flash': {
    promptPer1M: 0.15,
    completionPer1M: 0.6,
    currency: 'usd',
  },
};

describe('Server-side calculateCost', () => {
  it('calculates claude-sonnet-5-5 cost correctly', () => {
    const result = calculateCost(
      {
        promptTokens: 1_000_000,
        completionTokens: 1_000_000,
        totalTokens: 2_000_000,
      },
      'claude-sonnet-5-5',
      PRICING,
      4.0
    );

    // $2.00 prompt + $10.00 completion = $12.00 provider, $48.00 billed
    expect(result.providerCost).toBeCloseTo(12.0);
    expect(result.billedCost).toBeCloseTo(48.0);
    expect(result.markup).toBe(4.0);
  });

  it('calculates gpt-4o cost correctly', () => {
    const result = calculateCost(
      {
        promptTokens: 500_000,
        completionTokens: 100_000,
        totalTokens: 600_000,
      },
      'gpt-4o',
      PRICING,
      4.0
    );

    // 0.5M * $2.50/M = $1.25 prompt
    // 0.1M * $10.00/M = $1.00 completion
    // total = $2.25 provider, $9.00 billed
    expect(result.providerCost).toBeCloseTo(2.25);
    expect(result.billedCost).toBeCloseTo(9.0);
  });

  it('calculates gemini-2.5-pro cost correctly', () => {
    const result = calculateCost(
      { promptTokens: 100_000, completionTokens: 50_000, totalTokens: 150_000 },
      'gemini-2.5-pro',
      PRICING,
      4.0
    );

    // 0.1M * $1.25/M = $0.125 prompt
    // 0.05M * $10.00/M = $0.50 completion
    // total = $0.625 provider, $2.50 billed
    expect(result.providerCost).toBeCloseTo(0.625);
    expect(result.billedCost).toBeCloseTo(2.5);
  });

  it('uses default markup of 4.0', () => {
    const result = calculateCost(
      { promptTokens: 1_000_000, completionTokens: 0, totalTokens: 1_000_000 },
      'claude-haiku-5-5',
      PRICING
    );

    // $0.10 * 4 = $0.40
    expect(result.providerCost).toBeCloseTo(0.1);
    expect(result.billedCost).toBeCloseTo(0.4);
  });

  it('throws for unknown model', () => {
    expect(() =>
      calculateCost(
        { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
        'imaginary-model-9000',
        PRICING
      )
    ).toThrow("No pricing for model 'imaginary-model-9000'");
  });

  it('handles zero usage', () => {
    const result = calculateCost(
      { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      'gpt-4o-mini',
      PRICING
    );

    expect(result.providerCost).toBe(0);
    expect(result.billedCost).toBe(0);
    expect(result.breakdown.promptCost).toBe(0);
    expect(result.breakdown.completionCost).toBe(0);
  });

  it('returns correct breakdown', () => {
    const result = calculateCost(
      {
        promptTokens: 2_000_000,
        completionTokens: 500_000,
        totalTokens: 2_500_000,
      },
      'gpt-4.1',
      PRICING,
      5.0
    );

    // 2M * $2.00/M = $4.00 prompt
    // 0.5M * $8.00/M = $4.00 completion
    expect(result.breakdown.promptTokens).toBe(2_000_000);
    expect(result.breakdown.completionTokens).toBe(500_000);
    expect(result.breakdown.promptCost).toBeCloseTo(4.0);
    expect(result.breakdown.completionCost).toBeCloseTo(4.0);
    expect(result.providerCost).toBeCloseTo(8.0);
    expect(result.billedCost).toBeCloseTo(40.0);
    expect(result.markup).toBe(5.0);
  });

  it('pricing is consistent between all supported models', () => {
    const models = [
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'gpt-4o',
      'gpt-4o-mini',
      'gpt-4.1',
      'gpt-4.1-mini',
      'o3-mini',
      'gemini-2.0-flash',
      'gemini-2.5-pro',
      'gemini-2.5-flash',
    ];

    for (const model of models) {
      const result = calculateCost(
        { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
        model,
        PRICING
      );
      expect(result.providerCost).toBeGreaterThanOrEqual(0);
      expect(result.billedCost).toBeGreaterThanOrEqual(result.providerCost);
      expect(result.markup).toBe(4.0);
    }
  });
});
