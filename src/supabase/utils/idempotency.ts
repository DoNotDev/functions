// packages/functions/src/supabase/utils/idempotency.ts

/**
 * @fileoverview Idempotency keys of the Supabase functions
 * @description The keys table is a system table: its functions run with the service role
 * (`postgresIdempotencyKeys` refuses any other). System module (`SERVICE_CLIENT_MODULES`).
 *
 * @version 0.1.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

import type { IdempotencyKeys } from '../../shared/idempotency/index.js';
import { postgresIdempotencyKeys } from '../../shared/idempotency/postgres.js';
import { createAdminClient } from '../serviceClient.js';

/**
 * The idempotency keys of a request, on Postgres with the service role.
 *
 * @returns The store
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export function supabaseIdempotencyKeys(): IdempotencyKeys {
  return postgresIdempotencyKeys(createAdminClient());
}
