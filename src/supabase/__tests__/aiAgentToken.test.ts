/**
 * @fileoverview Unit tests for `supabaseAgentToken`, the default MCP token check of the Supabase
 * `ai` function: Auth (`getUser`) decides; the agent is the verified token's `client_id` claim,
 * none for the user's own session token; a token Auth refuses is null.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import { supabaseAgentToken } from '../ai/createAIFunction.js';

/** An unsigned JWT with this payload (read only after `getUser` accepted it). */
function jwt(payload: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'ES256' })}.${part(payload)}.sig`;
}

function admin(getUser: unknown): SupabaseClient {
  // why: supabaseAgentToken reads auth.getUser only
  return { auth: { getUser } } as unknown as SupabaseClient;
}

const accepted = vi.fn(async () => ({ data: { user: { id: 'u1' } }, error: null }));

describe('supabaseAgentToken', () => {
  it('an OAuth token: the user, and the agent from its client_id claim', async () => {
    const token = jwt({ sub: 'u1', client_id: 'client-1', aud: 'authenticated' });
    expect(await supabaseAgentToken(admin(accepted), token)).toEqual({ sub: 'u1', clientId: 'client-1' });
    expect(accepted).toHaveBeenCalledWith(token);
  });

  it("the user's own session token (no client_id): the user, no agent", async () => {
    expect(await supabaseAgentToken(admin(accepted), jwt({ sub: 'u1' }))).toEqual({ sub: 'u1', clientId: null });
  });

  it('a token Auth refuses (forged, expired, revoked session): null', async () => {
    const refused = vi.fn(async () => ({ data: { user: null }, error: new Error('session_not_found') }));
    expect(await supabaseAgentToken(admin(refused), jwt({ sub: 'u1', client_id: 'client-1' }))).toBeNull();
  });
});
