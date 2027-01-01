/**
 * @fileoverview No Vercel function lets the request decide who the caller is
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import { privateNoteEntity } from '@dndev/test-entities';
import type { NextApiRequest, NextApiResponse } from 'next';
import { vi } from 'vitest';

vi.mock('stripe', async () => ({
  default: (await import('./identityFakes.js')).FakeStripe,
}));
vi.mock('@donotdev/firebase/server', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...(await import('./identityFakes.js')).fakeFirebase,
}));

import {
  authorizationOf,
  BILLING_CONFIG,
  BODY,
  CHECKOUT_INPUT,
  VICTIM_UID,
} from './identityFakes.js';
import { identitySuite } from './identitySuite.js';
import type { IdentityCase, SentRequest } from './identitySuite.js';
import * as vercel from '../vercel/api/index.js';
import * as vercelCrud from '../vercel/crud.js';

type Handler = (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>;

/** Sends to an API route; the forged fields also go in the query and a header. */
function to(
  handler: Handler,
  method = 'POST',
  backend: 'supabase' | 'firebase' = 'firebase'
): IdentityCase['send'] {
  return async ({ actor, body, forged }: SentRequest) => {
    const answer = { ok: false, body: undefined as unknown };
    const res = {
      status(code: number) {
        answer.ok = code < 400;
        return res;
      },
      json(value: unknown) {
        answer.body = value;
        return res;
      },
      setHeader: () => res,
      end: () => res,
    };
    const req = {
      method,
      query: forged,
      headers: {
        'x-user-id': forged.userId,
        ...(await authorizationOf(actor, backend)),
      },
      body,
    };
    try {
      await handler(
        req as unknown as NextApiRequest,
        res as unknown as NextApiResponse
      );
      return answer;
    } catch (error) {
      return { ok: false, body: String(error) };
    }
  };
}

const checkout = {
  body: BODY.checkout,
  legitimate: CHECKOUT_INPUT,
  forged: [{ metadata: { userId: VICTIM_UID } }],
};

const cases: Record<string, IdentityCase> = {
  getCustomClaims: { send: to(vercel.getCustomClaims, 'GET') },
  getUserAuthStatus: { send: to(vercel.getUserAuthStatus, 'GET') },
  createSetCustomClaimsHandler: {
    send: to(
      vercel.createSetCustomClaimsHandler({ allowedClaimKeys: ['locale'] })
    ),
    body: { customClaims: { locale: 'fr' } },
  },
  removeCustomClaims: {
    send: to(vercel.removeCustomClaims),
    body: { claimsToRemove: ['locale'] },
  },

  'createCheckoutSession on Firebase': {
    send: to(
      vercel.createCheckoutSession(BILLING_CONFIG, { backend: 'firebase' })
    ),
    ...checkout,
  },
  'createCheckoutSession on Supabase': {
    send: to(
      vercel.createCheckoutSession(BILLING_CONFIG, { backend: 'supabase' }),
      'POST',
      'supabase'
    ),
    ...checkout,
  },
  cancelSubscription: { send: to(vercel.cancelSubscription()) },
  changePlan: {
    send: to(vercel.changePlan(BILLING_CONFIG)),
    body: BODY.changePlan,
  },
  createCustomerPortal: {
    send: to(vercel.createCustomerPortal()),
    body: BODY.portal,
  },
  refreshSubscriptionStatus: { send: to(vercel.refreshSubscriptionStatus()) },

  exchangeToken: { send: to(vercel.exchangeToken()), body: BODY.exchange },
  grantGitHubAccess: {
    send: to(vercel.grantGitHubAccess()),
    body: BODY.github,
    acts: 'admin',
  },
  revokeGitHubAccess: {
    send: to(vercel.revokeGitHubAccess),
    body: BODY.github,
    acts: 'admin',
  },
  checkGitHubAccess: {
    send: to(vercel.checkGitHubAccess()),
    body: BODY.github,
    acts: 'admin',
  },

  createVercelCrudFunctions: {
    send: to(vercelCrud.createVercelCrudFunctions({ privateNoteEntity })),
    body: { _functionName: 'create_private_notes', payload: { body: 'text' } },
    forged: [{ payload: { body: 'text', createdById: VICTIM_UID } }],
  },
};

const PLATFORM = { reason: 'server setup, no user' };

identitySuite({ ...vercel, ...vercelCrud }, cases, {
  createStripeWebhook: {
    reason: "Stripe's signature decides, there is no user",
  },
  validateEnvironment: PLATFORM,
  initializeFirebaseAdmin: PLATFORM,
  getFirebaseAdmin: PLATFORM,
});
