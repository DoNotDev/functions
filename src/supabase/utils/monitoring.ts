/**
 * @fileoverview Monitoring and metrics utilities for Supabase Edge Functions
 * @description Provides metrics collection and analytics queries using Postgres table.
 * The queries count and average in the database (data API aggregates, `pgrst.db_aggregates_enabled`,
 * set by the generated SQL): reading the rows would stop at the API's row limit.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Operation metrics data structure
 */
export interface OperationMetrics {
  operation: string;
  userId?: string;
  status: 'success' | 'failed' | 'pending';
  durationMs?: number;
  metadata?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
}

/**
 * Record operation metrics for monitoring
 *
 * @param supabaseAdmin - Supabase admin client
 * @param metrics - Operation metrics to record
 */
export async function recordOperationMetrics(
  supabaseAdmin: SupabaseClient,
  metrics: OperationMetrics
): Promise<void> {
  try {
    const { error } = await supabaseAdmin.from('operation_metrics').insert({
      operation: metrics.operation,
      user_id: metrics.userId || null,
      status: metrics.status,
      duration_ms: metrics.durationMs || null,
      metadata: metrics.metadata || null,
      error_code: metrics.errorCode || null,
      error_message: metrics.errorMessage || null,
    });

    if (error) {
      console.error('[monitoring] Record failed:', error);
    }
  } catch (error) {
    console.error('[monitoring] Record failed:', error);
  }
}

/**
 * Get failure rate for an operation
 *
 * @param supabaseAdmin - Supabase admin client
 * @param operation - Operation name
 * @param hours - Time window in hours (default: 24)
 * @returns Failure rate (0-100)
 */
export async function getFailureRate(
  supabaseAdmin: SupabaseClient,
  operation: string,
  hours: number = 24
): Promise<number> {
  try {
    const cutoffTime = new Date();
    cutoffTime.setHours(cutoffTime.getHours() - hours);

    const { data, error } = await supabaseAdmin
      .from('operation_metrics')
      .select('status, count:count()')
      .eq('operation', operation)
      .gte('timestamp', cutoffTime.toISOString());
    if (error) throw error;

    const counts = data as unknown as { status: string; count: number }[];
    const total = counts.reduce((sum, { count }) => sum + count, 0);
    const failed = counts.find(({ status }) => status === 'failed')?.count ?? 0;
    return total === 0 ? 0 : (failed / total) * 100;
  } catch (error) {
    console.error('[monitoring] Get failure rate failed:', error);
    return 0;
  }
}

/**
 * Get operation counts by user
 *
 * @param supabaseAdmin - Supabase admin client
 * @param userId - User ID
 * @param hours - Time window in hours (default: 24)
 * @returns Record of operation names to counts
 */
export async function getOperationCounts(
  supabaseAdmin: SupabaseClient,
  userId: string,
  hours: number = 24
): Promise<Record<string, number>> {
  try {
    const cutoffTime = new Date();
    cutoffTime.setHours(cutoffTime.getHours() - hours);

    const { data, error } = await supabaseAdmin
      .from('operation_metrics')
      .select('operation, count:count()')
      .eq('user_id', userId)
      .gte('timestamp', cutoffTime.toISOString());
    if (error) throw error;

    const counts = data as unknown as { operation: string; count: number }[];
    return Object.fromEntries(counts.map(({ operation, count }) => [operation, count]));
  } catch (error) {
    console.error('[monitoring] Get operation counts failed:', error);
    return {};
  }
}

/**
 * Get slow operations (above threshold)
 *
 * @param supabaseAdmin - Supabase admin client
 * @param thresholdMs - Duration threshold in milliseconds
 * @param hours - Time window in hours (default: 24)
 * @returns Array of operations with average duration
 */
export async function getSlowOperations(
  supabaseAdmin: SupabaseClient,
  thresholdMs: number,
  hours: number = 24
): Promise<Array<{ operation: string; avgDuration: number; count: number }>> {
  try {
    const cutoffTime = new Date();
    cutoffTime.setHours(cutoffTime.getHours() - hours);

    const { data, error } = await supabaseAdmin
      .from('operation_metrics')
      .select('operation, avgDuration:duration_ms.avg(), count:count()')
      .gte('timestamp', cutoffTime.toISOString())
      .not('duration_ms', 'is', null);
    if (error) throw error;

    const operations = data as unknown as { operation: string; avgDuration: number | string; count: number }[];
    return operations
      .map(({ operation, avgDuration, count }) => ({ operation, avgDuration: Number(avgDuration), count }))
      .filter(({ avgDuration }) => avgDuration >= thresholdMs)
      .sort((a, b) => b.avgDuration - a.avgDuration)
      .map((row) => ({ ...row, avgDuration: Math.round(row.avgDuration) }));
  } catch (error) {
    console.error('[monitoring] Get slow operations failed:', error);
    return [];
  }
}
