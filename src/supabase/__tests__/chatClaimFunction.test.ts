/**
 * @fileoverview Unit tests for `createChatClaimFunction`: signed-in callers only (role `user`, no
 * guest option), the body's conversation id must be a UUID, the SQL function gets the verified
 * account (never one from the body), its boolean is the result, a database error fails the call.
 * The base handler is stubbed (its auth and rate limit are tested with it).
 */

import * as v from 'valibot';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { createSupabaseHandler } = vi.hoisted(() => ({
  createSupabaseHandler: vi.fn(() => async () => new Response()),
}));
vi.mock('../baseFunction.js', () => ({ createSupabaseHandler }));

import { CHAT_CLAIM } from '@donotdev/core/server';
import type { ChatClaimRequest, ChatClaimResult } from '@donotdev/core/server';

import {
  ChatClaimRequestSchema,
  createChatClaimFunction,
} from '../ai/createChatClaimFunction.js';

type Handler = (
  data: ChatClaimRequest,
  ctx: { uid: string; supabaseAdmin: unknown }
) => Promise<ChatClaimResult>;

const conversationId = '0f8fad5b-d9cb-469f-a165-70867728950e';

/** The handler given to the base wrapper, and the admin client's `rpc` answering `answer`. */
function claimHandler(answer: { data: unknown; error: { message: string } | null }) {
  createChatClaimFunction();
  const args = createSupabaseHandler.mock.calls.at(-1) as unknown[];
  const rpc = vi.fn(async () => answer);
  return { handler: args[2] as Handler, rpc, admin: { rpc } };
}

describe('createChatClaimFunction', () => {
  beforeEach(() => {
    createSupabaseHandler.mockClear();
  });

  it('is the framework function for signed-in callers only', () => {
    createChatClaimFunction();
    const args = createSupabaseHandler.mock.calls[0] as unknown[];
    expect(args[0]).toBe(CHAT_CLAIM.FUNCTION);
    expect(CHAT_CLAIM.FUNCTION).toBe('chatbot-claim');
    expect(args[3]).toBe('user');
    expect(args[5]).toBeUndefined();
  });

  it('takes a UUID conversation id only', () => {
    expect(v.safeParse(ChatClaimRequestSchema, { conversationId }).success).toBe(true);
    expect(v.safeParse(ChatClaimRequestSchema, { conversationId: 'abc' }).success).toBe(false);
    expect(v.safeParse(ChatClaimRequestSchema, {}).success).toBe(false);
  });

  it('calls the SQL function with the verified account and returns its answer', async () => {
    const { handler, rpc, admin } = claimHandler({ data: true, error: null });
    expect(
      await handler({ conversationId }, { uid: 'user-1', supabaseAdmin: admin })
    ).toEqual({ claimed: true });
    expect(rpc).toHaveBeenCalledWith(CHAT_CLAIM.SQL_FUNCTION, {
      p_conversation_id: conversationId,
      p_user_id: 'user-1',
    });
  });

  it('passes a refusal through as claimed: false', async () => {
    const { handler, admin } = claimHandler({ data: false, error: null });
    expect(
      await handler({ conversationId }, { uid: 'user-1', supabaseAdmin: admin })
    ).toEqual({ claimed: false });
  });

  it('fails the call on a database error or an unexpected answer', async () => {
    const failed = claimHandler({ data: null, error: { message: 'boom' } });
    await expect(
      failed.handler({ conversationId }, { uid: 'user-1', supabaseAdmin: failed.admin })
    ).rejects.toThrow(/chatbot-claim: boom/);
    const odd = claimHandler({ data: 3, error: null });
    await expect(
      odd.handler({ conversationId }, { uid: 'user-1', supabaseAdmin: odd.admin })
    ).rejects.toThrow(/not a boolean/);
  });
});
