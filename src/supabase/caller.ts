/**
 * @fileoverview Who calls, and the database acting as them (S1, A1-A, A2-B, C1-A, C2-B)
 * @description Every request a user, a guest, a visitor or an AI task makes runs as its caller,
 * so the database enforces the entity's rules (row policies, column grants, the write claim):
 * - {@link verifyAccessToken}: a request's Supabase Auth token checked locally against the
 *   project's published keys (JWKS, cached per isolate; no call to Auth per request), then
 *   {@link sessionOfClaims} names its caller. A token this server minted is refused there: it
 *   never leaves the server.
 * - {@link asCaller}: a Supabase client whose requests carry a short-lived token minted for
 *   the caller ({@link mintCallerToken}: ES256, the imported signing key in secret
 *   `DNDEV_SIGNING_JWK`, `dndev_via: 'service'` so the database accepts its writes).
 * - {@link databaseRoleOf}: the caller's database role (`anon`, `authenticated`,
 *   `dndev_visitor`, `dndev_user`, `dndev_user_<tier>`, `dndev_admin`, `dndev_super`), from its
 *   role and, for a tier, the role the database gave the user (`auth.users.role`, written by the
 *   generated SQL's trigger `dndev_set_user_role` and carried by its tokens): the minted token's
 *   `role` claim.
 * - {@link withMemberships}: the caller's tenant memberships (`dndev_memberships`), read as the
 *   caller, for code that needs them; the database reads them itself for its scope policies.
 *
 * @version 0.1.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

import { createClient } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createRemoteJWKSet, importJWK, jwtVerify, SignJWT } from 'jose';
import type { JWK, JWTVerifyGetKey } from 'jose';

import {
  DEFAULT_SUBSCRIPTION,
  DoNotDevError,
  USER_ROLES,
  membershipEntity,
} from '@donotdev/core/server';
import type { Caller, UserRole } from '@donotdev/core/server';
import { defaultFieldMapper } from '@donotdev/supabase/server';

import { readEnv } from '../shared/env.js';
import { effectiveTier } from '../shared/utils.js';

/** Secret holding the private signing JWK (JSON, with `kid`) the project trusts. */
export const SIGNING_JWK_ENV = 'DNDEV_SIGNING_JWK';

/** Lifetime of a minted caller token, in seconds (the contract caps it at 300). */
export const CALLER_TOKEN_TTL_SECONDS = 120;

/** The `dndev_via` claim of a minted token: the database accepts writes only with it. */
export const SERVICE_VIA = 'service';

/** A minted token is renewed this long before it expires. */
const RENEW_MARGIN_MS = 20_000;

/** Audience of every Supabase user token, and of the minted ones. */
const AUDIENCE = 'authenticated';

/**
 * A caller and what its minted token carries beyond it: the user's `app_metadata` (a visitor's
 * holds `tenant_id`; a guest's is empty) and, for an agent's token, its OAuth client.
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export interface CallerSession {
  readonly caller: Caller;
  readonly appMetadata: Readonly<Record<string, unknown>>;
  /**
   * The OAuth client of an agent's token (its `client_id` claim: an MCP agent acting for the
   * user), copied into the minted token so the database's audit and policies still see which
   * agent acted. Absent for the user's own session.
   */
  readonly clientId?: string;
  /**
   * The client address of a guest's request, copied into the minted token: the database counts
   * a guest's creates by it (`Entity.rateLimit.create`).
   */
  readonly clientIp?: string;
}

/** The caller with no session: a guest (`anon`). */
export const GUEST_CALLER: Caller = Object.freeze({ uid: null, get role() { return USER_ROLES.GUEST; }, tier: DEFAULT_SUBSCRIPTION.tier, memberships: [] });

/** The guest's session. */
export const GUEST_SESSION: CallerSession = Object.freeze({ caller: GUEST_CALLER, appMetadata: {} });

function env(key: string): string {
  return readEnv(key) || '';
}

function envOrThrow(key: string): string {
  const value = env(key);
  if (!value) throw new Error(`Missing environment variable: ${key}`);
  return value;
}

/**
 * Environment variable naming the Auth issuer when it differs from `<SUPABASE_URL>/auth/v1`
 * (Supabase's own edge-function convention): a local stack, whose functions reach Auth at an
 * internal URL while its tokens carry the public one. Unset on a hosted project.
 */
export const AUTH_ISSUER_ENV = 'SB_JWT_ISSUER';

/** The project's Auth URL as this function reaches it (`<SUPABASE_URL>/auth/v1`): its keys. */
function authUrl(): string {
  return `${envOrThrow('SUPABASE_URL').replace(/\/$/, '')}/auth/v1`;
}

/** The project's Auth issuer: the `iss` of user and minted tokens ({@link AUTH_ISSUER_ENV}, else {@link authUrl}). */
function authIssuer(): string {
  return env(AUTH_ISSUER_ENV) || authUrl();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A Supabase user's CRUD role: `app_metadata.role` (set only by the service role), `'user'`
 * when unset.
 *
 * @param appMetadata - The user's `app_metadata`
 * @returns The role
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function userRoleOf(appMetadata: Readonly<Record<string, unknown>> | null | undefined): UserRole {
  const role = (appMetadata ?? {}).role;
  return typeof role === 'string' && role ? (role as UserRole) : USER_ROLES.USER;
}

/**
 * The caller of verified token claims (or of a user record's): an anonymous session is a guest
 * with an id (guest rights only); a user has its `app_metadata.role`, effective tier and
 * database role; `aal` is copied (MFA).
 *
 * @param claims - Verified claims: `sub`, `role` (the database's), `app_metadata`, `is_anonymous`, `aal`, `client_id` (an agent's token)
 * @param now - The time of the check (effective tier)
 * @returns The caller's session
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export function sessionOfClaims(
  claims: { sub: string; role?: unknown; app_metadata?: unknown; is_anonymous?: unknown; aal?: unknown; client_id?: unknown },
  now: Date = new Date()
): CallerSession {
  const appMetadata = isRecord(claims.app_metadata) ? claims.app_metadata : {};
  const anonymous = claims.is_anonymous === true;
  const aal = claims.aal === 'aal1' || claims.aal === 'aal2' ? claims.aal : undefined;
  const caller: Caller = {
    uid: claims.sub,
    role: anonymous ? USER_ROLES.GUEST : userRoleOf(appMetadata),
    tier: anonymous ? DEFAULT_SUBSCRIPTION.tier : effectiveTier(appMetadata.subscription, now),
    memberships: [],
    ...(aal ? { aal } : {}),
    ...(!anonymous && typeof claims.role === 'string' && claims.role ? { databaseRole: claims.role } : {}),
  };
  const clientId = typeof claims.client_id === 'string' && claims.client_id ? claims.client_id : undefined;
  return { caller, appMetadata, ...(clientId ? { clientId } : {}) };
}

let projectKeys: { url: string; keys: JWTVerifyGetKey } | null = null;

/** The project's published signing keys (cached per isolate; refetched only on an unknown `kid`). */
function projectKeySet(): JWTVerifyGetKey {
  const url = `${authUrl()}/.well-known/jwks.json`;
  if (projectKeys?.url !== url) projectKeys = { url, keys: createRemoteJWKSet(new URL(url)) };
  return projectKeys.keys;
}

/**
 * Verifies a request's Supabase Auth access token locally (signature against the project's
 * JWKS, issuer, audience, expiry) and names its caller. A token carrying `dndev_via` (minted by
 * this server) is refused: clients never hold one.
 *
 * @param token - The bearer token
 * @param keys - The verification keys (default: the project's JWKS)
 * @returns The caller's session
 * @throws {Error} The token is invalid, expired, minted here, or has no subject
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export async function verifyAccessToken(
  token: string,
  keys: JWTVerifyGetKey = projectKeySet()
): Promise<CallerSession> {
  const { payload } = await jwtVerify(token, keys, {
    issuer: authIssuer(),
    audience: AUDIENCE,
    algorithms: ['ES256', 'RS256'],
  });
  if (payload.dndev_via !== undefined) throw new Error('A server-minted token is not a request token');
  if (typeof payload.sub !== 'string' || !payload.sub) throw new Error('The token has no subject');
  return sessionOfClaims({ ...payload, sub: payload.sub });
}

/** Prefix of the tier roles the generated SQL creates: `dndev_user_<tier>`. */
const TIER_ROLE_PREFIX = 'dndev_user_';

/**
 * The database role of a caller: `dndev_visitor` (a visitor), `anon` (a guest), `authenticated`
 * (an anonymous session: guest rights), `dndev_super`, `dndev_admin`, else the tier role the
 * database gave the user (`caller.databaseRole`), else `dndev_user`. The database alone knows
 * which tiers have a role; an effective tier back to the free one drops it (fail closed).
 *
 * @param caller - The caller
 * @returns The role name
 *
 * @version 0.2.0
 * @since 0.6.0
 */
export function databaseRoleOf(caller: Caller): string {
  if (caller.visitor) return 'dndev_visitor';
  if (caller.uid === null) return 'anon';
  if (caller.role === USER_ROLES.SUPER) return 'dndev_super';
  if (caller.role === USER_ROLES.ADMIN) return 'dndev_admin';
  if (caller.role !== USER_ROLES.USER) return 'authenticated';
  const given = caller.databaseRole;
  return given?.startsWith(TIER_ROLE_PREFIX) && caller.tier !== DEFAULT_SUBSCRIPTION.tier ? given : 'dndev_user';
}

let signing: { raw: string; key: CryptoKey | Uint8Array; kid: string } | null = null;

/** The imported signing key ({@link SIGNING_JWK_ENV}), parsed once per value. */
async function signingKey(): Promise<{ key: CryptoKey | Uint8Array; kid: string }> {
  const raw = envOrThrow(SIGNING_JWK_ENV);
  if (signing?.raw === raw) return signing;
  const jwk = JSON.parse(raw) as JWK;
  if (typeof jwk.kid !== 'string' || !jwk.kid || typeof jwk.d !== 'string')
    throw new Error(`${SIGNING_JWK_ENV} must be a private EC P-256 JWK with a kid`);
  signing = { raw, key: await importJWK(jwk, 'ES256'), kid: jwk.kid };
  return signing;
}

/**
 * Mints the caller's token: ES256 with the imported signing key; `iss` the project's Auth,
 * `aud` `authenticated`, `sub` (the user; a visitor's id; none for a guest), `role` (its
 * database role), `iat`, `exp` ({@link CALLER_TOKEN_TTL_SECONDS}), `app_metadata` (a visitor's:
 * `tenant_id`), `is_anonymous`, `aal` (copied), `client_id` (an agent's, copied: MCP audit and
 * attribution), `client_ip` (a guest's), `dndev_via: 'service'`.
 *
 * @param session - The caller and its `app_metadata`
 * @param now - Epoch milliseconds of the mint
 * @returns The signed token
 * @throws {Error} `DNDEV_SIGNING_JWK` or `SUPABASE_URL` missing or malformed
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export async function mintCallerToken(session: CallerSession, now: number = Date.now()): Promise<string> {
  const { key, kid } = await signingKey();
  const { caller } = session;
  const iat = Math.floor(now / 1000);
  const sub = caller.visitor ? caller.visitor.visitorId : caller.uid;
  const jwt = new SignJWT({
    role: databaseRoleOf(caller),
    app_metadata: caller.visitor ? { tenant_id: caller.visitor.tenantId } : session.appMetadata,
    is_anonymous: !caller.visitor && caller.uid !== null && caller.role === USER_ROLES.GUEST,
    dndev_via: SERVICE_VIA,
    ...(caller.aal ? { aal: caller.aal } : {}),
    ...(session.clientId ? { client_id: session.clientId } : {}),
    ...(session.clientIp ? { client_ip: session.clientIp } : {}),
  })
    .setProtectedHeader({ alg: 'ES256', kid, typ: 'JWT' })
    .setIssuer(authIssuer())
    .setAudience(AUDIENCE)
    .setIssuedAt(iat)
    .setExpirationTime(iat + CALLER_TOKEN_TTL_SECONDS);
  return (sub ? jwt.setSubject(sub) : jwt).sign(key);
}

/**
 * A Supabase client acting as the caller: each request carries the caller's minted token
 * (minted on first use, renewed before expiry), so row policies, column grants and the write
 * claim decide, on the data API, Storage and Realtime alike.
 *
 * @param session - The caller and its `app_metadata`
 * @returns The caller's client
 * @throws {Error} `SUPABASE_URL` or `SUPABASE_ANON_KEY` is missing
 *
 * @example
 * ```typescript
 * const db = asCaller(ctx.session);
 * const { data } = await db.from('orders').select('id,total'); // the caller's rows only
 * ```
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export function asCaller(session: CallerSession): SupabaseClient {
  let minted: { jwt: string; expiresAt: number } | null = null;
  return createClient(envOrThrow('SUPABASE_URL'), envOrThrow('SUPABASE_ANON_KEY'), {
    accessToken: async () => {
      const now = Date.now();
      if (!minted || minted.expiresAt - now < RENEW_MARGIN_MS) {
        minted = { jwt: await mintCallerToken(session, now), expiresAt: now + CALLER_TOKEN_TTL_SECONDS * 1000 };
      }
      return minted.jwt;
    },
  });
}

/**
 * The caller with its tenant memberships (`dndev_memberships`: a member reads its own rows),
 * read as the caller. A guest or a visitor has none; memberships already read are kept.
 *
 * @param session - The caller's session
 * @param db - The caller's client ({@link asCaller})
 * @returns The session with `caller.memberships`
 * @throws {DoNotDevError} `internal` when the read fails
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export async function withMemberships(session: CallerSession, db: SupabaseClient): Promise<CallerSession> {
  const { caller } = session;
  if (caller.uid === null || caller.visitor || caller.memberships.length > 0) return session;
  const column = (field: string): string => defaultFieldMapper.toBackendField(field);
  const { data, error } = await db
    .from(membershipEntity.collection)
    .select(`${column('tenantId')},${column('role')}`)
    .eq(column('userId'), caller.uid);
  if (error) throw new DoNotDevError(`Memberships of ${caller.uid} cannot be read: ${error.message}`, 'internal');
  const memberships = ((data ?? []) as unknown as Record<string, unknown>[]).map((row) => ({
    tenantId: String(row[column('tenantId')]),
    role: String(row[column('role')]),
  }));
  return { ...session, caller: { ...caller, memberships } };
}
