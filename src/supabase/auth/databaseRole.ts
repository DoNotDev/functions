// packages/functions/src/supabase/auth/databaseRole.ts

/**
 * @fileoverview Acting as a user who has no session here
 * @description {@link callerById}: an approved AI task's requester, an MCP agent's user, read
 * now from Auth. The user's database role (`auth.users.role`) is the database's own: the
 * generated SQL sets it from `app_metadata` (role, effective tier) on every update of the user
 * (trigger `dndev_set_user_role`) and resets expired tiers (`dndev_sync_user_roles`, pg_cron).
 * System module: it uses the service-role client.
 *
 * @version 0.2.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

import type { SupabaseClient, User } from '@supabase/supabase-js';

import { sessionOfClaims } from '../caller.js';
import type { CallerSession } from '../caller.js';
import { createAdminClient } from '../serviceClient.js';

async function userById(admin: SupabaseClient, userId: string): Promise<User> {
  const { data, error } = await admin.auth.admin.getUserById(userId);
  if (error || !data.user) throw new Error(`User ${userId} cannot be read: ${error?.message ?? 'no such user'}`);
  return data.user;
}

/**
 * The session of a user who has no session in this request (an approved AI task's requester,
 * an MCP agent's user): the user record read now (roles, effective tier, `app_metadata`), never
 * what a client sends. Pass it to `asCaller`.
 *
 * @param userId - The user
 * @param admin - The service-role client (default: a new one)
 * @returns The caller's session
 * @throws {Error} Auth does not know the user (no caller is guessed)
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export async function callerById(userId: string, admin: SupabaseClient = createAdminClient()): Promise<CallerSession> {
  const user = await userById(admin, userId);
  return sessionOfClaims({ sub: user.id, role: user.role, app_metadata: user.app_metadata, is_anonymous: user.is_anonymous });
}
