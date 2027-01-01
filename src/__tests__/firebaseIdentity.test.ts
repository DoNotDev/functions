/**
 * @fileoverview No Firebase function lets the request decide who the caller is
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import { privateNoteEntity } from '@dndev/test-entities';
import * as v from 'valibot';
import { vi } from 'vitest';

vi.mock('stripe', async () => ({
  default: (await import('./identityFakes.js')).FakeStripe,
}));
vi.mock('@donotdev/firebase/server', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...(await import('./identityFakes.js')).fakeFirebase,
}));

import {
  BILLING_CONFIG,
  BODY,
  CHECKOUT_INPUT,
  claimsOf,
  FOREIGN_RECORD,
  UID,
  VICTIM_UID,
} from './identityFakes.js';
import { identitySuite } from './identitySuite.js';
import type { IdentityCase, SentRequest } from './identitySuite.js';
import * as firebase from '../firebase/index.js';

const RECORD = {
  id: "the record asked for: the entity's access and ownership decide with the caller",
};
const AUTHOR = { createdById: VICTIM_UID };

/** Sends to a callable: the caller is only in `request.auth`, the forged fields in the rest. */
function to(callable: object | undefined): IdentityCase['send'] {
  return async ({ actor, body, forged }: SentRequest) => {
    const { run } = callable as { run: (request: unknown) => Promise<unknown> };
    try {
      const answer = await run({
        data: body,
        auth: actor
          ? {
              uid: UID[actor],
              token: { uid: UID[actor], ...claimsOf(UID[actor]) },
              rawToken: 'raw',
            }
          : undefined,
        rawRequest: {
          headers: { 'x-user-id': forged.userId },
          get: () => undefined,
          query: forged,
          body,
        },
        acceptsStreaming: false,
      });
      return { ok: true, body: answer };
    } catch (error) {
      return { ok: false, body: String(error) };
    }
  };
}

const crud = firebase.createCrudFunctions({ privateNoteEntity });
const notes = (operation: string) => to(crud[`${operation}_private_notes`]);

const cases: Record<string, IdentityCase> = {
  createBaseFunction: {
    send: to(
      firebase.createBaseFunction(
        {},
        v.looseObject({}),
        'who',
        async (_data, { uid, caller }) => ({ uid, caller })
      )
    ),
  },

  getCustomClaims: { send: to(firebase.getCustomClaims()) },
  getUserAuthStatus: { send: to(firebase.getUserAuthStatus()) },
  setCustomClaims: {
    send: to(firebase.setCustomClaims({ allowedClaimKeys: ['locale'] })),
    body: { customClaims: { locale: 'fr' } },
  },
  removeCustomClaims: {
    send: to(firebase.removeCustomClaims()),
    body: { claimsToRemove: ['locale'] },
  },
  listAuthUsers: { send: to(firebase.listAuthUsers()), acts: 'admin' },

  createCheckoutSession: {
    send: to(firebase.createCheckoutSession(BILLING_CONFIG)),
    body: BODY.checkout,
    legitimate: CHECKOUT_INPUT,
    forged: [{ metadata: { userId: VICTIM_UID } }],
  },
  cancelSubscription: { send: to(firebase.cancelSubscription()) },
  changePlan: {
    send: to(firebase.changePlan(BILLING_CONFIG)),
    body: BODY.changePlan,
  },
  createCustomerPortal: {
    send: to(firebase.createCustomerPortal()),
    body: BODY.portal,
  },
  refreshSubscriptionStatus: { send: to(firebase.refreshSubscriptionStatus()) },

  createExchangeToken: {
    send: to(firebase.createExchangeToken(['github'])),
    body: BODY.exchange,
  },
  createRefreshToken: {
    send: to(firebase.createRefreshToken(['github'])),
    body: BODY.refreshToken,
  },
  disconnect: { send: to(firebase.disconnect), body: BODY.disconnect },
  createDisconnect: {
    send: to(firebase.createDisconnect(['github'])),
    body: BODY.disconnect,
  },
  getConnections: { send: to(firebase.getConnections) },
  grantGitHubAccess: {
    send: to(firebase.grantGitHubAccess),
    body: BODY.github,
    acts: 'admin',
  },
  revokeGitHubAccess: {
    send: to(firebase.revokeGitHubAccess),
    body: BODY.github,
    acts: 'admin',
  },
  checkGitHubAccess: {
    send: to(firebase.checkGitHubAccess),
    body: BODY.github,
    acts: 'admin',
  },

  'createCrudFunctions create': {
    send: notes('create'),
    body: { payload: { body: 'text' } },
    forged: [{ payload: { body: 'text', ...AUTHOR } }],
  },
  'createCrudFunctions get': {
    send: notes('get'),
    body: { id: 'row-1' },
    legitimate: RECORD,
    refused: { id: FOREIGN_RECORD },
  },
  'createCrudFunctions list': { send: notes('list') },
  'createCrudFunctions update': {
    send: notes('update'),
    body: { id: 'row-1', payload: { body: 'text' } },
    legitimate: RECORD,
    refused: { id: FOREIGN_RECORD },
    forged: [{ payload: { body: 'text', ...AUTHOR } }],
  },
  'createCrudFunctions delete': {
    send: notes('delete'),
    body: { id: 'row-1' },
    legitimate: RECORD,
    refused: { id: FOREIGN_RECORD },
  },
  'createCrudFunctions bulk': {
    send: notes('bulk'),
    body: { inserts: [{ body: 'text' }] },
    forged: [{ inserts: [{ body: 'text', ...AUTHOR }] }],
  },
  aggregateEntities: {
    send: to(
      firebase.aggregateEntities(
        'private_notes',
        v.looseObject({}),
        { metrics: [{ field: '*', operation: 'count', as: 'total' }] },
        privateNoteEntity
      )
    ),
  },
};

const SERVER = {
  reason: 'server helper: takes the user from the code that calls it',
};
const PLATFORM = { reason: 'reads the environment, no user' };

identitySuite(firebase, cases, {
  createStripeWebhook: {
    reason: "Stripe's signature decides, there is no user",
  },
  checkExpiredSubscriptions: { reason: 'scheduled: no request' },
  billingHealth: PLATFORM,
  validateEnvironment: PLATFORM,
  isFirestoreConfigured: PLATFORM,
  isFirestoreAvailable: PLATFORM,
  firestoreIdempotencyKeys: SERVER,
  createEntity: { through: 'createCrudFunctions create' },
  createEntityLogicFactory: { through: 'createCrudFunctions create' },
  getEntity: { through: 'createCrudFunctions get' },
  getEntityLogicFactory: { through: 'createCrudFunctions get' },
  listEntities: { through: 'createCrudFunctions list' },
  listEntitiesLogicFactory: { through: 'createCrudFunctions list' },
  updateEntity: { through: 'createCrudFunctions update' },
  updateEntityLogicFactory: { through: 'createCrudFunctions update' },
  deleteEntity: { through: 'createCrudFunctions delete' },
  deleteEntityLogicFactory: { through: 'createCrudFunctions delete' },
  bulkEntity: { through: 'createCrudFunctions bulk' },
  bulkEntityLogicFactory: { through: 'createCrudFunctions bulk' },
  aggregateEntitiesLogicFactory: { through: 'aggregateEntities' },
  getCustomClaimsHelper: SERVER,
  setCustomClaimsHelper: SERVER,
  grantGitHubAccessHelper: SERVER,
  grantGitHubTeamAccessHelper: SERVER,
  revokeGitHubTeamAccessHelper: SERVER,
  checkGitHubTeamAccessHelper: SERVER,
});
