/**
 * @fileoverview Base Vercel function that handles all common concerns
 * @description Rate limiting, monitoring, authentication, validation - all in one place
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import * as v from 'valibot';

import type { SecurityContext } from '@donotdev/core';

import { answerError } from './errorResponse.js';
import { getSupabaseAdmin } from './supabaseAdmin.js';
import {
  parseAuthBackend,
  verifyAuthToken,
} from '../shared/utils/internal/auth.js';
import type { AuthProvider } from '../shared/utils/internal/auth.js';
import { recordPaymentMetrics } from '../shared/utils/internal/monitoring.js';
import {
  checkRateLimitWithFirestore,
  DEFAULT_RATE_LIMITS,
} from '../shared/utils/internal/rateLimiter.js';
import type { RateLimitConfig } from '../shared/utils/internal/rateLimiter.js';
import { checkRateLimitWithPostgres } from '../supabase/utils/rateLimiter.js';

/**
 * Base Vercel function that handles all common concerns
 * Users just provide their business logic
 *
 * @throws DoNotDevError (`invalid-argument`) at construction when `provider` is
 * neither `'firebase'` nor `'supabase'`
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function createVercelBaseFunction<TRequest, TResponse>(
  method: string,
  schema: v.BaseSchema<unknown, TRequest, v.BaseIssue<unknown>>,
  operation: string,
  businessLogic: (
    req: NextApiRequest,
    res: NextApiResponse,
    data: TRequest,
    context: {
      uid: string;
    }
  ) => Promise<TResponse>,
  security?: SecurityContext,
  /** Auth provider for token verification. Auto-detects via provider registry if omitted. */
  provider?: AuthProvider
) {
  if (provider !== undefined) parseAuthBackend(provider);

  return async (
    req: NextApiRequest,
    res: NextApiResponse
  ): Promise<TResponse> => {
    try {
      if (req.method !== method) {
        return res
          .status(405)
          .json({ error: 'Method not allowed' }) as TResponse;
      }

      const validationResult = v.safeParse(schema, req.body);
      if (!validationResult.success) {
        return res.status(400).json({
          error: `Validation failed: ${validationResult.issues.map((e) => e.message).join(', ')}`,
        }) as TResponse;
      }

      const validatedData = validationResult.output;

      const uid = await verifyAuthToken(req, provider);

      const rateLimitKey = `${operation}_${uid}`;
      const rateLimitsByOperation: Partial<
        Record<string, RateLimitConfig>
      > = DEFAULT_RATE_LIMITS;
      const rateLimitConfig =
        rateLimitsByOperation[operation] || DEFAULT_RATE_LIMITS.api;
      const rateLimitResult =
        provider === 'supabase'
          ? await checkRateLimitWithPostgres(
              await getSupabaseAdmin(),
              rateLimitKey,
              rateLimitConfig
            )
          : await checkRateLimitWithFirestore(rateLimitKey, rateLimitConfig);

      if (!rateLimitResult.allowed) {
        security?.audit({
          type: 'rate_limit.exceeded',
          userId: uid,
          metadata: { operation, remaining: 0 },
        });
        return res.status(429).json({
          error: `Rate limit exceeded. Try again in ${rateLimitResult.blockRemainingSeconds} seconds.`,
          retryAfter: rateLimitResult.blockRemainingSeconds,
        }) as TResponse;
      }

      const result = await businessLogic(req, res, validatedData, { uid });

      if (result === undefined || result === null) {
        console.warn(
          `[${operation}] businessLogic returned ${result} — ensure the handler returns a value or calls res.json() directly`
        );
      }

      if (process.env.ENABLE_METRICS === 'true') {
        await recordPaymentMetrics({
          operation,
          userId: uid,
          status: 'success',
          timestamp: new Date().toISOString(),
          metadata: {
            requestId: (req.headers['x-request-id'] as string) || 'unknown',
          },
        });
      }

      return result;
    } catch (error) {
      if (process.env.ENABLE_METRICS === 'true') {
        await recordPaymentMetrics({
          operation,
          userId: req.headers.authorization ? 'authenticated' : 'anonymous',
          status: 'failed' as const,
          timestamp: new Date().toISOString(),
          metadata: {
            error: error instanceof Error ? error.message : 'Unknown error',
            requestId: (req.headers['x-request-id'] as string) || 'unknown',
          },
        });
      }

      return answerError(res, error) as TResponse;
    }
  };
}
