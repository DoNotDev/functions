/**
 * @fileoverview Unit tests of the caller (`caller.ts`): who a verified token names
 * (`sessionOfClaims`: role, effective tier, anonymous sessions as guests, `aal`), the database
 * role of each caller (`databaseRoleOf`), the minted caller token (`mintCallerToken`: ES256,
 * the contract's claims, `dndev_via: 'service'`, at most 300 s), the local check of a request
 * token (`verifyAccessToken`: signature, issuer, audience, expiry; a minted token refused), and
 * the client acting as a caller (`asCaller`: the token minted once, reused).
 */

import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify, SignJWT } from 'jose';
import type { JWK } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const createClient = vi.hoisted(() => vi.fn((url: string, key: string, options: unknown) => ({ url, key, options })));
vi.mock('@supabase/supabase-js', () => ({ createClient }));

import { effectiveTier } from '../../shared/utils.js';
import {
  asCaller,
  AUTH_ISSUER_ENV,
  CALLER_TOKEN_TTL_SECONDS,
  databaseRoleOf,
  GUEST_SESSION,
  mintCallerToken,
  sessionOfClaims,
  verifyAccessToken,
} from '../caller.js';
import { visitorSession } from '../visitor.js';

const URL_ = 'https://example.supabase.co';
const ISSUER = `${URL_}/auth/v1`;
const NOW = Date.parse('2026-12-15T12:00:00Z');
const LATER = '2027-01-15T00:00:00.000Z';
const EARLIER = '2026-12-01T00:00:00.000Z';

const subscription = (tier: string, status: string, subscriptionEnd: string | null) => ({
  tier,
  status,
  subscriptionEnd,
  updatedAt: EARLIER,
});

let publicJwk: JWK;
let privateKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256', { extractable: true });
  privateKey = pair.privateKey as CryptoKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' };
  const privateJwk = { ...(await exportJWK(pair.privateKey)), kid: 'k1' };
  Object.assign(process.env, {
    SUPABASE_URL: URL_,
    SUPABASE_ANON_KEY: 'anon-key',
    DNDEV_SIGNING_JWK: JSON.stringify(privateJwk),
  });
});
afterAll(() => {
  for (const key of ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'DNDEV_SIGNING_JWK']) delete process.env[key];
});

/** Verifies a token with the test key's public half (what PostgREST does with the project's JWKS). */
const verified = async (token: string) =>
  (await jwtVerify(token, createLocalJWKSet({ keys: [publicJwk] }), { issuer: ISSUER, audience: 'authenticated' })).payload;

describe('sessionOfClaims', () => {
  it('a user: app_metadata role, effective tier, aal copied', () => {
    const { caller, appMetadata } = sessionOfClaims(
      { sub: 'u1', app_metadata: { role: 'admin', subscription: subscription('pro', 'active', LATER) }, aal: 'aal2' },
      new Date(NOW)
    );
    expect(caller).toEqual({ uid: 'u1', role: 'admin', tier: 'pro', memberships: [], aal: 'aal2' });
    expect(appMetadata.role).toBe('admin');
  });

  it("no role claim is 'user'; an anonymous session is a guest with an id", () => {
    expect(sessionOfClaims({ sub: 'u1' }).caller.role).toBe('user');
    expect(sessionOfClaims({ sub: 'a1', is_anonymous: true, app_metadata: { role: 'admin' } }).caller).toEqual({
      uid: 'a1',
      role: 'guest',
      tier: 'free',
      memberships: [],
    });
  });
});

describe('effectiveTier', () => {
  const at = new Date(NOW);
  it.each([
    ['active, ends later', subscription('pro', 'active', LATER), 'pro'],
    ['active, no end', subscription('pro', 'active', null), 'pro'],
    ['active, ended', subscription('pro', 'active', EARLIER), 'free'],
    ['in trial, ends later', subscription('pro', 'trialing', LATER), 'pro'],
    ['in trial, ended', subscription('pro', 'trialing', EARLIER), 'free'],
    ['canceled', subscription('pro', 'canceled', LATER), 'free'],
    ['none', undefined, 'free'],
    ['malformed (fail closed)', { tier: 'pro' }, 'free'],
  ])('%s', (_label, claims, tier) => {
    expect(effectiveTier(claims, at)).toBe(tier);
  });
});

describe('databaseRoleOf', () => {
  const user = (role: string, tier = 'free', databaseRole?: string) => ({ uid: 'u1', role, tier, memberships: [], databaseRole }) as never;
  it.each([
    ['a guest', GUEST_SESSION.caller, 'anon'],
    ['a visitor', visitorSession('t1', 'v1').caller, 'dndev_visitor'],
    ['an anonymous session', user('guest'), 'authenticated'],
    ['a user', user('user'), 'dndev_user'],
    ['a pro user', user('user', 'pro', 'dndev_user_pro'), 'dndev_user_pro'],
    ['a tier above every tier with a role (ai ≥ pro)', user('user', 'ai', 'dndev_user_pro'), 'dndev_user_pro'],
    ['a tier without a database role', user('user', 'pro', 'dndev_user'), 'dndev_user'],
    ['an ended tier whose role the database has not reset yet', user('user', 'free', 'dndev_user_pro'), 'dndev_user'],
    ['a role the generated SQL does not give a user', user('user', 'pro', 'service_role'), 'dndev_user'],
    ['an admin', user('admin', 'pro', 'dndev_user_pro'), 'dndev_admin'],
    ['a super', user('super'), 'dndev_super'],
  ])('%s', (_label, caller, role) => {
    expect(databaseRoleOf(caller)).toBe(role);
  });
});

describe('mintCallerToken', () => {
  it("a user's token: the contract's claims, signed with the imported key", async () => {
    const session = sessionOfClaims(
      { sub: 'u1', role: 'dndev_user_pro', app_metadata: { subscription: subscription('pro', 'active', LATER) }, aal: 'aal2' },
      new Date(NOW)
    );
    const token = await mintCallerToken(session);
    const payload = await verified(token);
    expect(payload).toMatchObject({
      iss: ISSUER,
      aud: 'authenticated',
      sub: 'u1',
      role: 'dndev_user_pro',
      is_anonymous: false,
      aal: 'aal2',
      dndev_via: 'service',
      app_metadata: session.appMetadata,
    });
    expect(Number(payload.exp) - Number(payload.iat)).toBe(CALLER_TOKEN_TTL_SECONDS);
    expect(CALLER_TOKEN_TTL_SECONDS).toBeLessThanOrEqual(300);
    expect(JSON.parse(Buffer.from(token.split('.')[0] ?? '', 'base64url').toString())).toEqual({
      alg: 'ES256',
      kid: 'k1',
      typ: 'JWT',
    });
  });

  it('verifies against the project keys (signature, issuer, audience)', async () => {
    const payload = await verified(await mintCallerToken(sessionOfClaims({ sub: 'u1' })));
    expect(payload.dndev_via).toBe('service');
  });

  it("an agent's token keeps its OAuth client (client_id); the user's own has none", async () => {
    const agent = sessionOfClaims({ sub: 'u1', client_id: 'client-1' });
    expect(agent.clientId).toBe('client-1');
    expect((await verified(await mintCallerToken(agent))).client_id).toBe('client-1');
    expect((await verified(await mintCallerToken(sessionOfClaims({ sub: 'u1' })))).client_id).toBeUndefined();
  });

  it("a visitor's token: dndev_visitor, its id as sub, the tenant in app_metadata", async () => {
    const payload = await verified(await mintCallerToken(visitorSession('tenant-a', 'v-1')));
    expect(payload).toMatchObject({ sub: 'v-1', role: 'dndev_visitor', app_metadata: { tenant_id: 'tenant-a' } });
  });

  it("a guest's token: anon, no sub", async () => {
    const payload = await verified(await mintCallerToken(GUEST_SESSION));
    expect(payload.role).toBe('anon');
    expect(payload.sub).toBeUndefined();
    const addressed = await verified(await mintCallerToken({ ...GUEST_SESSION, clientIp: '203.0.113.7' }));
    expect(addressed.client_ip).toBe('203.0.113.7');
  });

  it('fails without the signing key', async () => {
    const saved = process.env.DNDEV_SIGNING_JWK;
    delete process.env.DNDEV_SIGNING_JWK;
    await expect(mintCallerToken(GUEST_SESSION)).rejects.toThrow(/DNDEV_SIGNING_JWK/);
    process.env.DNDEV_SIGNING_JWK = saved;
  });
});

describe('verifyAccessToken', () => {
  const keys = () => createLocalJWKSet({ keys: [publicJwk] });
  const authToken = (claims: Record<string, unknown>, issuer = ISSUER, ttl = 3600) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setIssuer(issuer)
      .setAudience('authenticated')
      .setSubject('u1')
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + ttl)
      .sign(privateKey);

  it("an Auth token: the caller of its claims, no call to Auth", async () => {
    const token = await authToken({ role: 'authenticated', app_metadata: { role: 'admin' }, aal: 'aal1' });
    expect((await verifyAccessToken(token, keys())).caller).toEqual({
      uid: 'u1',
      role: 'admin',
      tier: 'free',
      memberships: [],
      aal: 'aal1',
      databaseRole: 'authenticated',
    });
  });

  it('refuses a token minted by this server (clients never hold one)', async () => {
    await expect(verifyAccessToken(await authToken({ dndev_via: 'service' }), keys())).rejects.toThrow(/server-minted/);
  });

  it('refuses another issuer, an expired token, a forged signature', async () => {
    await expect(verifyAccessToken(await authToken({}, 'https://evil.example/auth/v1'), keys())).rejects.toThrow();
    await expect(verifyAccessToken(await authToken({}, ISSUER, -60), keys())).rejects.toThrow();
    const other = await generateKeyPair('ES256');
    const forged = await new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setSubject('u1')
      .setExpirationTime('1h')
      .sign(other.privateKey);
    await expect(verifyAccessToken(forged, keys())).rejects.toThrow();
  });

  it('SB_JWT_ISSUER names the issuer when it differs from SUPABASE_URL (a local stack)', async () => {
    const publicIssuer = 'http://127.0.0.1:54321/auth/v1';
    process.env[AUTH_ISSUER_ENV] = publicIssuer;
    try {
      expect((await verifyAccessToken(await authToken({}, publicIssuer), keys())).caller.uid).toBe('u1');
      await expect(verifyAccessToken(await authToken({}), keys())).rejects.toThrow();
    } finally {
      delete process.env[AUTH_ISSUER_ENV];
    }
  });
});

describe('asCaller', () => {
  it('a client on the anon key whose token is minted once, then reused', async () => {
    const client = asCaller(sessionOfClaims({ sub: 'u1' })) as unknown as {
      url: string;
      key: string;
      options: { accessToken: () => Promise<string> };
    };
    expect(client.url).toBe(URL_);
    expect(client.key).toBe('anon-key');
    const first = await client.options.accessToken();
    expect(await client.options.accessToken()).toBe(first);
    expect((await verified(first)).sub).toBe('u1');
  });
});
