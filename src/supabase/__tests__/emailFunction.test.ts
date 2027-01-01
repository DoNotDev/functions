/**
 * @fileoverview Unit tests of `send-email`: the sender comes from the server config, a caller
 * writes to their own verified address only, an admin to anyone.
 */

import * as v from 'valibot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Run = (
  data: Record<string, unknown>,
  ctx: { uid: string; userRole: string }
) => Promise<Response>;

const { created, getUserById, send } = vi.hoisted(() => ({
  created: { schema: null as unknown, run: null as unknown },
  getUserById: vi.fn(),
  send: vi.fn(),
}));

vi.mock('../baseFunction.js', () => ({
  createSupabaseHandler: (_op: string, schema: unknown, run: unknown) => {
    created.schema = schema;
    created.run = run;
  },
}));
vi.mock('../serviceClient.js', () => ({
  createAdminClient: () => ({ auth: { admin: { getUserById } } }),
}));
vi.mock('../../shared/email/resendProvider.js', () => ({
  createResendProvider: () => ({ send }),
}));

import { createEmailFunction } from '../email/createEmailFunction.js';

const BODY = { templateId: 'welcome', data: {}, locale: 'en' };
const USER = { uid: 'me', userRole: 'user' };

/** The account of the caller, as Supabase Auth returns it. */
function account(email_confirmed_at: string | null) {
  return {
    data: { user: { email: 'me@example.com', email_confirmed_at } },
    error: null,
  };
}

describe('createEmailFunction', () => {
  let run: Run;

  beforeEach(() => {
    vi.stubEnv('RESEND_API_KEY', 're_unit');
    getUserById.mockReset().mockResolvedValue(account('2026-01-01T00:00:00Z'));
    send.mockReset().mockResolvedValue({ messageId: 'm1' });
    createEmailFunction({
      provider: 'resend',
      defaultFrom: 'App <noreply@example.com>',
      replyTo: 'support@example.com',
      templates: { welcome: { subject: () => 'Hi', html: () => '<p>Hi</p>' } },
    });
    run = created.run as Run;
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(['from', 'replyTo'])('refuses a body with "%s"', (key) => {
    const schema = created.schema as v.GenericSchema;
    expect(v.safeParse(schema, BODY).success).toBe(true);
    expect(
      v.safeParse(schema, { ...BODY, [key]: 'ceo@example.com' }).success
    ).toBe(false);
  });

  it("writes to the caller's address, from the configured sender", async () => {
    expect((await run(BODY, USER)).status).toBe(200);
    expect(getUserById).toHaveBeenCalledWith('me');
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'me@example.com',
        from: 'App <noreply@example.com>',
        replyTo: 'support@example.com',
      })
    );
  });

  it('accepts the own address in any case', async () => {
    await run({ ...BODY, to: 'Me@Example.com' }, USER);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'me@example.com' })
    );
  });

  it("refuses someone else's address", async () => {
    await expect(
      run({ ...BODY, to: 'victim@example.com' }, USER)
    ).rejects.toMatchObject({ code: 'permission-denied' });
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses a caller whose address is not verified', async () => {
    getUserById.mockResolvedValue(account(null));
    await expect(run(BODY, USER)).rejects.toMatchObject({
      code: 'permission-denied',
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('lets an admin write to anyone', async () => {
    await run(
      { ...BODY, to: 'member@example.com' },
      { uid: 'boss', userRole: 'admin' }
    );
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'member@example.com' })
    );
  });
});
