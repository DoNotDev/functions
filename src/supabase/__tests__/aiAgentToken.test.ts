/**
 * @fileoverview Unit tests for `supabaseAgentToken`, the default MCP token check of the Supabase
 * `ai` function: the token is verified locally (`verifyAccessToken`); the agent is the verified
 * token's `client_id` claim, none for the user's own session token; a refused token is null.
 */

import { describe, expect, it, vi } from 'vitest';

const verify = vi.fn();
vi.mock('../caller.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../caller.js')>()),
  verifyAccessToken: (token: string) => verify(token),
}));

import { supabaseAgentToken } from '../ai/createAIFunction.js';
import { sessionOfClaims } from '../caller.js';

/** An unsigned JWT with this payload (its claims read only once `verifyAccessToken` accepted it). */
function jwt(payload: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'ES256' })}.${part(payload)}.sig`;
}

describe('supabaseAgentToken', () => {
  it('an OAuth token: the user, and the agent from its client_id claim', async () => {
    verify.mockResolvedValueOnce(sessionOfClaims({ sub: 'u1', client_id: 'client-1' }));
    const token = jwt({ sub: 'u1', client_id: 'client-1', aud: 'authenticated' });
    expect(await supabaseAgentToken(token)).toEqual({ sub: 'u1', clientId: 'client-1' });
    expect(verify).toHaveBeenCalledWith(token);
  });

  it("the user's own session token (no client_id): the user, no agent", async () => {
    verify.mockResolvedValueOnce(sessionOfClaims({ sub: 'u1' }));
    expect(await supabaseAgentToken(jwt({ sub: 'u1' }))).toEqual({ sub: 'u1', clientId: null });
  });

  it('a refused token (forged, expired, minted by the server): null', async () => {
    verify.mockRejectedValueOnce(new Error('signature verification failed'));
    expect(await supabaseAgentToken(jwt({ sub: 'u1', client_id: 'client-1' }))).toBeNull();
  });
});
