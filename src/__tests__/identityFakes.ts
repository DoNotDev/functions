/**
 * @fileoverview What a server function can reach, faked: network, Firebase Admin, Stripe
 * @description Every fake records what goes out. Each identifier of B, the user nobody signed in
 * as, contains `victim`.
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import { exportJWK, generateKeyPair, SignJWT } from 'jose';

/** Who sends the request; `null` is a request without a token. */
export type Actor = 'user' | 'admin' | null;

/** The user id of each actor; Supabase Auth takes only UUIDs. */
export const UID = {
  user: 'aaaaaaaa-0000-4000-8000-000000000000',
  admin: 'dddddddd-0000-4000-8000-000000000000',
};

/** B's user id. */
export const VICTIM_UID = 'bbbbbbbb-0000-4000-8000-000000000000';

/** Whether `line` names B: every other identifier of B contains `victim`. */
export function namesVictim(line: string): boolean {
  return line.includes('victim') || line.includes(VICTIM_UID);
}

/** What the function under test sent out, one line per call. */
export const sent: string[] = [];

/** `value` as one string. */
export function text(value: unknown): string {
  return typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
}

/** Records one thing a function sent out. */
export function record(...parts: unknown[]): void {
  sent.push(parts.map(text).join(' '));
}

/** The stored claims of a user: everyone has a subscription, only the admin is one. */
export function claimsOf(uid: string): Record<string, unknown> {
  const suffix = uid === VICTIM_UID ? 'victim' : uid;
  return {
    role: uid === UID.admin ? 'admin' : 'user',
    locale: 'en',
    subscription: {
      tier: 'pro',
      status: 'active',
      subscriptionEnd: null,
      subscriptionId: `sub_${suffix}`,
      customerId: `cus_${suffix}`,
    },
  };
}

function emailOf(uid: string): string {
  return uid === VICTIM_UID ? 'victim@example.com' : `${uid}@example.com`;
}

/** A billing configuration with one plan. */
export const BILLING_CONFIG = {
  pro: {
    type: 'StripeSubscription',
    name: 'Pro',
    price: 1000,
    currency: 'EUR',
    priceId: 'price_1',
    tier: 'pro',
    duration: '1month',
  },
} as never;

/** Valid bodies used on every platform. */
export const BODY = {
  checkout: {
    billingConfigKey: 'pro',
    successUrl: 'https://app.example/ok',
    cancelUrl: 'https://app.example/no',
  },
  changePlan: { newPriceId: 'price_1', billingConfigKey: 'pro' },
  portal: { returnUrl: 'https://app.example/billing' },
  exchange: {
    provider: 'github',
    purpose: 'api-access',
    code: 'code',
    redirectUri: 'https://app.example/callback',
  },
  refreshToken: {
    provider: 'github',
    refreshToken: 'refresh',
    redirectUri: 'https://app.example/callback',
  },
  disconnect: { provider: 'github', purpose: 'api-access' },
  github: {
    userId: UID.user,
    githubUsername: 'octocat',
    repoConfig: { owner: 'app', repo: 'private' },
  },
};

/** Checkout fields that are the payer's own input. */
export const CHECKOUT_INPUT = {
  customerEmail:
    'the address the payer types for the receipt; the payment belongs to metadata.userId',
};

function stripeSubscription(id: string) {
  return {
    id,
    status: 'active',
    customer: id.replace('sub_', 'cus_'),
    cancel_at_period_end: false,
    current_period_end: 1_900_000_000,
    items: { data: [{ id: 'si_1', current_period_end: 1_900_000_000 }] },
  };
}

/** Stripe's SDK: each method records its arguments; a webhook signature is always refused. */
export class FakeStripe {
  subscriptions = {
    retrieve: async (id: string) => {
      record('stripe.subscriptions.retrieve', id);
      return stripeSubscription(id);
    },
    update: async (id: string, params: unknown) => {
      record('stripe.subscriptions.update', id, params);
      return stripeSubscription(id);
    },
  };
  billingPortal = {
    sessions: {
      create: async (params: unknown) => {
        record('stripe.billingPortal.sessions.create', params);
        return { url: 'https://stripe.example/portal' };
      },
    },
  };
  checkout = {
    sessions: {
      create: async (params: unknown) => {
        record('stripe.checkout.sessions.create', params);
        return { id: 'cs_1', url: 'https://stripe.example/checkout' };
      },
    },
  };
  webhooks = {
    constructEventAsync: async () => {
      throw new Error('No signatures found matching the expected signature');
    },
  };
}

/** Id of a record that belongs to neither A nor an admin. */
export const FOREIGN_RECORD = 'row-foreign';

/** The document a Firestore read finds: A's, except {@link FOREIGN_RECORD}. */
function snapshot(id: string) {
  const owner = id === FOREIGN_RECORD ? 'user-c' : UID.user;
  return {
    id,
    exists: true,
    data: () => ({
      createdById: owner,
      body: 'text',
      status: 'available',
      credentials: { accessToken: 'token', refreshToken: 'refresh' },
    }),
    ref: firestoreNode('ref', id),
  };
}

/** Firestore: any chain of calls works and is recorded; a read finds the {@link snapshot} of its id. */
function firestoreNode(path: string, id = 'row-1'): unknown {
  const answers: Record<string, () => unknown> = {
    get: async () => ({
      ...snapshot(id),
      docs: [snapshot(id)],
      empty: false,
      size: 1,
    }),
    getAll: async () => [snapshot(id)],
  };
  return new Proxy(
    {},
    {
      get(_target, key) {
        if (typeof key !== 'string' || key === 'then' || key === 'toJSON')
          return undefined;
        if (key === 'id') return id;
        return (...args: unknown[]) => {
          if (key === 'runTransaction')
            return (args[0] as (tx: unknown) => unknown)(
              firestoreNode('tx', id)
            );
          record(`firestore.${path}.${key}`, args);
          const target =
            key === 'doc' && typeof args[0] === 'string' ? args[0] : id;
          return answers[key]?.() ?? firestoreNode(key, target);
        };
      },
    }
  );
}

/** `@donotdev/firebase/server`, recorded. An ID token here is the uid it names. */
export const fakeFirebase = {
  getFirebaseAdminFirestore: () => firestoreNode('db'),
  getFirebaseAdminAuth: () => ({
    verifyIdToken: async (token: string) => ({
      uid: token,
      ...claimsOf(token),
    }),
    getUser: async (uid: string) => {
      record('auth.getUser', uid);
      return {
        uid,
        email: emailOf(uid),
        emailVerified: true,
        customClaims: claimsOf(uid),
        metadata: {},
      };
    },
    setCustomUserClaims: async (uid: string, claims: unknown) =>
      record('auth.setCustomUserClaims', uid, claims),
    listUsers: async () => {
      record('auth.listUsers');
      return { users: [] };
    },
  }),
  FieldValue: { serverTimestamp: () => 'now', delete: () => 'deleted' },
  Timestamp: { now: () => 'now', fromDate: () => 'now' },
};

const SUPABASE_URL = 'https://project.supabase.co';
let signingKey: CryptoKey;
let projectKeys: unknown;

async function supabaseToken(actor: Exclude<Actor, null>): Promise<string> {
  return new SignJWT({
    app_metadata: claimsOf(UID[actor]),
    email: emailOf(UID[actor]),
  })
    .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
    .setSubject(UID[actor])
    .setIssuer(`${SUPABASE_URL}/auth/v1`)
    .setAudience('authenticated')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(signingKey);
}

/** The bearer token of `actor`: a signed Supabase token, or the fake Firebase one. */
export async function authorizationOf(
  actor: Actor,
  backend: 'supabase' | 'firebase'
): Promise<Record<string, string>> {
  if (actor === null) return {};
  return {
    authorization: `Bearer ${backend === 'supabase' ? await supabaseToken(actor) : UID[actor]}`,
  };
}

function supabaseUser(uid: string) {
  return {
    id: uid,
    email: emailOf(uid),
    email_confirmed_at: '2026-01-01T00:00:00Z',
    app_metadata: claimsOf(uid),
    user_metadata: {},
  };
}

const ROW = {
  id: 'row-1',
  body: 'text',
  status: 'available',
  createdById: UID.user,
  credentials: { accessToken: 'token', refreshToken: 'refresh' },
};

/** The network: Supabase Auth and data API, OAuth providers, GitHub and Resend. */
export async function fakeFetch(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.pathname.endsWith('/.well-known/jwks.json'))
    return Response.json(projectKeys);
  const claims = request.headers.get('authorization')?.split('.')[1];
  const body = await request.text();
  record(
    request.method,
    decodeURIComponent(url.href),
    body,
    claims ? Buffer.from(claims, 'base64url').toString() : ''
  );
  const user = /\/auth\/v1\/admin\/users\/(.+)$/.exec(url.pathname)?.[1];
  if (user) return Response.json(supabaseUser(user));
  if (url.pathname.endsWith('/auth/v1/admin/users'))
    return Response.json({ users: [] });
  if (url.pathname.endsWith('/rpc/rate_limit_check')) {
    return Response.json({
      allowed: true,
      remaining: 1,
      reset_at_epoch_ms: 0,
      block_remaining_seconds: null,
    });
  }
  if (url.pathname.endsWith('/rpc/idempotency_begin'))
    return Response.json({ state: 'new' });
  if (url.pathname.includes('/rpc/idempotency_')) return Response.json(true);
  if (url.pathname.endsWith('/dndev_memberships'))
    return Response.json([{ tenant_id: 'tenant-a', role: 'user' }]);
  if (url.pathname.startsWith('/rest/v1/')) {
    const one = request.headers.get('accept')?.includes('vnd.pgrst.object');
    return Response.json(one ? ROW : [ROW], {
      headers: { 'content-range': '0-0/1' },
    });
  }
  if (url.pathname.startsWith('/storage/v1/'))
    return Response.json({ url: '/object/upload/sign/row?token=signed' });
  return Response.json({
    id: 'm1',
    access_token: 'token',
    token_type: 'bearer',
    expires_in: 60,
  });
}

/**
 * Makes the project's signing keys.
 *
 * @returns The environment a deployed function finds
 */
export async function projectEnvironment(): Promise<Record<string, string>> {
  const pair = await generateKeyPair('ES256', { extractable: true });
  signingKey = pair.privateKey;
  projectKeys = {
    keys: [
      {
        ...(await exportJWK(pair.publicKey)),
        kid: 'k1',
        alg: 'ES256',
        use: 'sig',
      },
    ],
  };
  const env: Record<string, string> = {
    SUPABASE_URL,
    SUPABASE_ANON_KEY: 'anon-key',
    SUPABASE_SECRET_KEY: 'secret-key',
    DNDEV_SIGNING_JWK: JSON.stringify({
      ...(await exportJWK(pair.privateKey)),
      kid: 'k1',
    }),
    DISABLE_RATE_LIMITING: 'true',
    STRIPE_SECRET_KEY: 'sk_test_unit',
    STRIPE_WEBHOOK_SECRET: 'whsec_unit',
    GITHUB_CLIENT_ID: 'client',
    GITHUB_CLIENT_SECRET: 'client-secret',
    GITHUB_PERSONAL_ACCESS_TOKEN: 'github-token',
    RESEND_API_KEY: 're_unit',
    TYPESAFE_API_KEY: 'jev',
    FRONTEND_URL: 'https://app.example',
  };
  return env;
}
