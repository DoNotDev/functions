/**
 * @fileoverview Unit tests for the guest path of `createSupabaseHandler`: without `guests` every
 * caller needs a user session (unchanged); with `guests` a caller with no session (no bearer, or
 * the project's anon / publishable key) is a guest rate-limited per client IP with the guest
 * limit, while a user token is still verified (401 when invalid) and limited per account (the
 * handler's `rateLimit` when given, else the operation's default). With `visitors`, a guest
 * call carrying a site key is a visitor of the key's tenant, also counted per site.
 */

import * as v from 'valibot';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const verify = vi.fn();
const rpc = vi.fn();

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({ rpc })),
}));
vi.mock('../caller.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../caller.js')>()),
  verifyAccessToken: (token: string) => verify(token),
}));

import { createSupabaseHandler } from '../baseFunction.js';
import { sessionOfClaims } from '../caller.js';

const ENV = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SECRET_KEY: 'secret',
};

const GUEST_LIMIT = { maxAttempts: 10, windowMs: 60_000, blockDurationMs: 60_000 };

/** An unsigned JWT with this payload (the handler never trusts it without `verifyAccessToken`). */
function jwt(payload: Record<string, unknown>): string {
  const part = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'HS256' })}.${part(payload)}.sig`;
}

const USER_TOKEN = jwt({ sub: 'u1', role: 'authenticated' });
const ANON_KEY = jwt({ iss: 'supabase', role: 'anon' });

function request(authorization?: string): Request {
  return new Request('https://example.supabase.co/functions/v1/op', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': 'spoofed, 203.0.113.7',
      ...(authorization ? { authorization } : {}),
    },
    body: '{}',
  });
}

const seen = vi.fn();
const seenPrincipal = vi.fn();
function handler(guests: boolean) {
  return createSupabaseHandler(
    'op',
    v.object({}),
    async (_data, ctx) => {
      seen({ uid: ctx.uid, userRole: ctx.userRole, guest: ctx.guest, caller: ctx.caller });
      seenPrincipal(ctx.principal);
      return { ok: true };
    },
    guests ? 'guest' : 'user',
    undefined,
    guests ? { guests: { rateLimit: GUEST_LIMIT } } : undefined
  );
}

describe('createSupabaseHandler guests', () => {
  beforeEach(() => {
    verify.mockReset();
    rpc.mockReset();
    seen.mockReset();
    seenPrincipal.mockReset();
    rpc.mockResolvedValue({
      data: {
        allowed: true,
        remaining: 5,
        reset_at_epoch_ms: Date.now() + 60_000,
        block_remaining_seconds: null,
      },
      error: null,
    });
    verify.mockImplementation(async (token: string) => {
      if (token !== USER_TOKEN) throw new Error('invalid JWT');
      return sessionOfClaims({ sub: 'u1', app_metadata: {} });
    });
    Object.assign(process.env, ENV);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    for (const key of Object.keys(ENV)) delete process.env[key];
    vi.restoreAllMocks();
  });

  it('fails loud at creation when guests are allowed on a role above guest', () => {
    expect(() =>
      createSupabaseHandler('op', v.object({}), async () => ({}), 'user', undefined, {
        guests: { rateLimit: GUEST_LIMIT },
      })
    ).toThrow(/requiredRole 'guest'/);
  });

  it('without guests: no session = 401, as before (no header, anon key)', async () => {
    expect((await handler(false)(request())).status).toBe(401);
    expect((await handler(false)(request(`Bearer ${ANON_KEY}`))).status).toBe(401);
    expect(verify).toHaveBeenCalledWith(ANON_KEY);
    expect(seen).not.toHaveBeenCalled();
  });

  it.each([
    ['no authorization header', undefined],
    ['the anon key as bearer', `Bearer ${ANON_KEY}`],
    ['a publishable key as bearer', 'Bearer sb_publishable_abc'],
  ])('with guests: %s is a guest, limited per client IP', async (_label, auth) => {
    const res = await handler(true)(request(auth));
    expect(res.status).toBe(200);
    expect(verify).not.toHaveBeenCalled();
    expect(seen).toHaveBeenCalledWith({
      uid: 'guest',
      userRole: 'guest',
      guest: true,
      caller: { kind: 'guest', ip: '203.0.113.7' },
    });
    expect(rpc).toHaveBeenCalledWith('rate_limit_check', {
      p_key: 'op_ip_203.0.113.7',
      p_max_attempts: 10,
      p_window_ms: 60_000,
      p_block_duration_ms: 60_000,
    });
  });

  it('with guests: a signed-in caller is verified and limited per account', async () => {
    const res = await handler(true)(request(`Bearer ${USER_TOKEN}`));
    expect(res.status).toBe(200);
    expect(seen).toHaveBeenCalledWith({
      uid: 'u1',
      userRole: 'user',
      guest: false,
      caller: { kind: 'user', uid: 'u1' },
    });
    expect(rpc).toHaveBeenCalledWith(
      'rate_limit_check',
      expect.objectContaining({ p_key: 'op_uid_u1', p_max_attempts: 100 })
    );
  });

  it("a signed-in caller is limited by the handler's own rateLimit when given", async () => {
    const limited = createSupabaseHandler(
      'op',
      v.object({}),
      async () => ({ ok: true }),
      'guest',
      undefined,
      {
        guests: { rateLimit: GUEST_LIMIT },
        rateLimit: { maxAttempts: 5, windowMs: 60_000, blockDurationMs: 60_000 },
      }
    );
    expect((await limited(request(`Bearer ${USER_TOKEN}`))).status).toBe(200);
    expect(rpc).toHaveBeenCalledWith('rate_limit_check', {
      p_key: 'op_uid_u1',
      p_max_attempts: 5,
      p_window_ms: 60_000,
      p_block_duration_ms: 60_000,
    });
  });

  it('with guests: an invalid or expired user token is refused, never a guest', async () => {
    const forged = jwt({ sub: 'someone', role: 'authenticated' });
    const res = await handler(true)(request(`Bearer ${forged}`));
    expect(res.status).toBe(401);
    expect(seen).not.toHaveBeenCalled();
  });

  it('with guests: a guest over its limit gets 429', async () => {
    rpc.mockResolvedValue({
      data: {
        allowed: false,
        remaining: 0,
        reset_at_epoch_ms: Date.now() + 60_000,
        block_remaining_seconds: 60,
      },
      error: null,
    });
    const res = await handler(true)(request());
    expect(res.status).toBe(429);
    expect(seen).not.toHaveBeenCalled();
  });

  describe('visitors', () => {
    const SITE_LIMIT = { maxAttempts: 50, windowMs: 60_000, blockDurationMs: 60_000 };
    const VISITOR = '0b0e4a5e-1c2d-4e3f-8a9b-0c1d2e3f4a5b';
    const visitorHandler = createSupabaseHandler(
      'op',
      v.object({}),
      async (_data, ctx) => {
        seenPrincipal(ctx.principal);
        return { ok: true };
      },
      'guest',
      undefined,
      {
        guests: { rateLimit: GUEST_LIMIT },
        visitors: { resolveSiteKey: async (key) => (key === 'site-a' ? 'tenant-a' : null), rateLimit: SITE_LIMIT },
      }
    );
    const visit = (siteKey: string) =>
      new Request('https://example.supabase.co/functions/v1/op', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dndev-site-key': siteKey, 'x-dndev-visitor': VISITOR },
        body: '{}',
      });

    it('a site key makes the guest a visitor of its tenant, counted per site', async () => {
      expect((await visitorHandler(visit('site-a'))).status).toBe(200);
      expect(seenPrincipal).toHaveBeenCalledWith(
        expect.objectContaining({ uid: null, role: 'guest', visitor: { tenantId: 'tenant-a', visitorId: VISITOR } })
      );
      expect(rpc).toHaveBeenCalledWith('rate_limit_check', expect.objectContaining({ p_key: 'op_site_ip_tenant-a', p_max_attempts: 50 }));
    });

    it('an unknown site key is refused', async () => {
      expect((await visitorHandler(visit('nope'))).status).toBe(401);
      expect(seenPrincipal).not.toHaveBeenCalled();
    });

    it('visitors need guests', () => {
      expect(() =>
        createSupabaseHandler('op', v.object({}), async () => ({}), 'guest', undefined, {
          visitors: { resolveSiteKey: async () => null, rateLimit: SITE_LIMIT },
        })
      ).toThrow(/needs options.guests/);
    });
  });
});
