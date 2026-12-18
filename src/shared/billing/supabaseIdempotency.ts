// packages/functions/src/shared/billing/supabaseIdempotency.ts

/**
 * @fileoverview Postgres (Supabase) webhook idempotency store
 * @description `webhook_events` table and its RPCs. Re-exported from
 * `idempotency.ts`.
 *
 * @version 0.2.0
 * @since 0.2.0
 * @author AMBROISE PARK Consulting
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import * as v from 'valibot';

import { handleError } from '../errorHandling.js';
import {
  RESERVATION_LEASE_MS,
  ReservationLostError,
  newOwnerToken,
} from './idempotencyContract.js';
import type {
  IdempotencyStore,
  ReservationResult,
} from './idempotencyContract.js';

export { WEBHOOK_EVENTS_SQL } from './webhookEventsSql.js';

const ReserveResultSchema = v.picklist(['reserved', 'processed', 'in_progress']);
const OwnedResultSchema = v.boolean();

/**
 * Postgres-backed store (Supabase). Requires {@link WEBHOOK_EVENTS_SQL}.
 *
 * @param supabaseAdmin - Supabase client created with the service role key
 *
 * @version 0.2.0
 * @since 0.2.0
 * @author AMBROISE PARK Consulting
 */
export function createSupabaseIdempotencyStore(
  supabaseAdmin: SupabaseClient
): IdempotencyStore {
  const call = async <T>(
    fn: string,
    args: Record<string, unknown>,
    schema: v.GenericSchema<unknown, T>
  ): Promise<T> => {
    const { data, error } = await supabaseAdmin.rpc(fn, args);
    if (error) throw handleError(error);
    const result = v.safeParse(schema, data);
    if (!result.success) {
      throw handleError(
        new Error(`${fn} returned an unexpected result: ${JSON.stringify(data)}`)
      );
    }
    return result.output;
  };

  return {
    async reserve(eventId): Promise<ReservationResult> {
      const ownerToken = newOwnerToken();
      const state = await call(
        'webhook_event_reserve',
        {
          p_event_id: eventId,
          p_owner_token: ownerToken,
          p_lease_seconds: RESERVATION_LEASE_MS / 1000,
        },
        ReserveResultSchema
      );
      return state === 'reserved' ? { state, ownerToken } : { state };
    },
    async markProcessed(eventId, ownerToken) {
      const owned = await call(
        'webhook_event_mark_processed',
        { p_event_id: eventId, p_owner_token: ownerToken },
        OwnedResultSchema
      );
      if (!owned) throw new ReservationLostError(eventId);
    },
    async release(eventId, ownerToken) {
      return call(
        'webhook_event_release',
        { p_event_id: eventId, p_owner_token: ownerToken },
        OwnedResultSchema
      );
    },
  };
}
