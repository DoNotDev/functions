/**
 * @fileoverview No Supabase function lets the request decide who the caller is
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
vi.mock('../supabase/ai/postgresStores.js', async () => {
  const { freshStores } =
    await import('../shared/ai/capabilities/__tests__/aiFixture.js');
  return { createPostgresAIStores: () => freshStores() };
});

import {
  authorizationOf,
  BILLING_CONFIG,
  BODY,
  CHECKOUT_INPUT,
  UID,
  VICTIM_UID,
} from './identityFakes.js';
import { identitySuite } from './identitySuite.js';
import type { IdentityCase, SentRequest } from './identitySuite.js';
import {
  defineAI,
  defineCapability,
} from '../shared/ai/capabilities/define.js';
import type { SupabaseHandlerContext } from '../supabase/baseFunction.js';
import * as supabase from '../supabase/index.js';

type Serve = (req: Request) => Promise<Response>;

const RECORD = {
  id: "the record asked for: the database decides with the caller's own token",
};
const AUTHOR = { createdById: VICTIM_UID };

/** Sends to a function served at `path`; the forged fields also go in the query and a header. */
function to(serve: Serve | undefined, path = 'function'): IdentityCase['send'] {
  return async ({ actor, body, forged }: SentRequest) => {
    if (!serve) throw new Error(`No function at ${path}`);
    const url = new URL(`https://project.supabase.co/functions/v1/${path}`);
    for (const [field, value] of Object.entries(forged))
      if (typeof value === 'string') url.searchParams.set(field, value);
    const response = await serve(
      new Request(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': crypto.randomUUID(),
          ...(Object.keys(forged).length > 0 && { 'x-user-id': VICTIM_UID }),
          ...(await authorizationOf(actor, 'supabase')),
        },
        body: JSON.stringify(body),
      })
    );
    return { ok: response.ok, body: await response.json() };
  };
}

const empty = v.object({});
const whoAmI = defineCapability<
  typeof empty,
  v.ObjectSchema<
    { uid: v.NullableSchema<v.StringSchema<undefined>, undefined> },
    undefined
  >,
  SupabaseHandlerContext
>({
  name: 'whoAmI',
  description: 'Names the caller',
  inputSchema: empty,
  outputSchema: v.object({ uid: v.nullable(v.string()) }),
  annotations: { readOnlyHint: true },
  handler: async (_input, ctx) => ({
    resultType: 'complete',
    structuredContent: { uid: ctx.platform.caller.uid },
  }),
});
const AI = {
  ai: defineAI<SupabaseHandlerContext>({
    bot: 'tenant-b',
    name: 'Shop',
    capabilities: [whoAmI],
    messages: {
      en: {
        'capability.whoAmI.title': 'Who am I',
        'capability.whoAmI.output.uid.title': 'User',
      },
    },
    can: async () => true,
    welcome: [{ id: 'all', text: 'capability.welcome.default' }],
    jev: { model: 'jev-test' },
  }),
};
const AI_CALL = { language: 'en', arguments: {} };
const AI_REVIEW = { language: 'en', arguments: { days: 1 } };

const crud = supabase.createSupabaseCrudFunctions({ privateNoteEntity });
const uploads = supabase.createSupabaseUploadFunctions([privateNoteEntity]);

const cases: Record<string, IdentityCase> = {
  createSupabaseHandler: {
    send: to(
      supabase.createSupabaseHandler(
        'who',
        v.looseObject({}),
        async (_data, ctx) => ({ uid: ctx.uid, caller: ctx.caller })
      )
    ),
  },
  createEdgeFunction: {
    send: to(
      supabase.createEdgeFunction(async (_req, ctx) => ctx.json(ctx.user))
    ),
  },

  createDeleteAccount: { send: to(supabase.createDeleteAccount()) },
  createGetCustomClaims: { send: to(supabase.createGetCustomClaims()) },
  createGetUserAuthStatus: { send: to(supabase.createGetUserAuthStatus()) },
  createSetCustomClaims: {
    send: to(supabase.createSetCustomClaims({ allowedClaimKeys: ['locale'] })),
    body: { customClaims: { locale: 'fr' } },
  },
  createRemoveCustomClaims: {
    send: to(supabase.createRemoveCustomClaims()),
    body: { claimsToRemove: ['locale'] },
  },
  createListAuthUsers: {
    send: to(supabase.createListAuthUsers()),
    acts: 'admin',
  },

  createCheckoutSession: {
    send: to(supabase.createCheckoutSession(BILLING_CONFIG)),
    body: BODY.checkout,
    legitimate: CHECKOUT_INPUT,
    forged: [{ metadata: { userId: VICTIM_UID } }],
  },
  createCancelSubscription: { send: to(supabase.createCancelSubscription()) },
  createChangePlan: {
    send: to(supabase.createChangePlan(BILLING_CONFIG)),
    body: BODY.changePlan,
  },
  createCustomerPortal: {
    send: to(supabase.createCustomerPortal()),
    body: BODY.portal,
  },
  createRefreshSubscriptionStatus: {
    send: to(supabase.createRefreshSubscriptionStatus()),
  },

  createExchangeToken: {
    send: to(supabase.createExchangeToken()),
    body: BODY.exchange,
  },
  createRefreshToken: {
    send: to(supabase.createRefreshToken()),
    body: BODY.refreshToken,
  },
  createDisconnect: {
    send: to(supabase.createDisconnect()),
    body: BODY.disconnect,
  },
  createGetConnections: { send: to(supabase.createGetConnections()) },

  createEmailFunction: {
    send: to(
      supabase.createEmailFunction({
        provider: 'resend',
        defaultFrom: 'App <noreply@example.com>',
        templates: {
          welcome: { subject: () => 'Hi', html: () => '<p>Hi</p>' },
        },
      })
    ),
    body: { templateId: 'welcome', data: {}, locale: 'en' },
  },

  createAIFunction: {
    send: to(supabase.createAIFunction(AI), 'ai/whoAmI'),
    body: AI_CALL,
  },
  createTenantAIFunction: {
    send: to(
      supabase.createTenantAIFunction(() => AI),
      'ai/tenant-b/whoAmI'
    ),
    body: AI_CALL,
  },
  createAIAdminFunction: {
    send: to(supabase.createAIAdminFunction(AI), 'ai-admin/botCapabilities'),
    body: AI_REVIEW,
    acts: 'admin',
  },
  createTenantAIAdminFunction: {
    send: to(
      supabase.createTenantAIAdminFunction(() => AI),
      'ai-admin/tenant-b/botCapabilities'
    ),
    body: AI_REVIEW,
    acts: 'admin',
  },

  createSupabaseCrudFunctions: {
    send: to(crud.serve),
    body: { _functionName: 'create_private_notes', payload: { body: 'text' } },
    forged: [{ payload: { body: 'text', ...AUTHOR } }],
  },
  createSupabaseGetEntity: {
    send: to(supabase.createSupabaseGetEntity(privateNoteEntity)),
    body: { id: 'row-1' },
    legitimate: RECORD,
  },
  createSupabaseCreateEntity: {
    send: to(supabase.createSupabaseCreateEntity(privateNoteEntity)),
    body: { payload: { body: 'text' } },
    forged: [{ payload: { body: 'text', ...AUTHOR } }],
  },
  createSupabaseUpdateEntity: {
    send: to(supabase.createSupabaseUpdateEntity(privateNoteEntity)),
    body: { id: 'row-1', payload: { body: 'text' } },
    legitimate: RECORD,
    forged: [{ payload: { body: 'text', ...AUTHOR } }],
  },
  createSupabaseDeleteEntity: {
    send: to(supabase.createSupabaseDeleteEntity(privateNoteEntity)),
    body: { id: 'row-1' },
    legitimate: RECORD,
  },
  createSupabaseListEntities: {
    send: to(supabase.createSupabaseListEntities(privateNoteEntity)),
  },
  createSupabaseAggregateEntities: {
    send: to(supabase.createSupabaseAggregateEntities(privateNoteEntity)),
    body: { aggregate: { field: 'body', operation: 'count' } },
  },
  createSupabaseBulkEntity: {
    send: to(supabase.createSupabaseBulkEntity(privateNoteEntity)),
    body: { inserts: [{ body: 'text' }] },
    forged: [{ inserts: [{ body: 'text', ...AUTHOR }] }],
  },
  createSupabaseUploadFunctions: {
    send: to(uploads.upload_uploads),
    body: {
      path: `private_notes/${UID.user}/a.webp`,
      contentType: 'image/webp',
      size: 1000,
    },
    forged: [{ path: `private_notes/${VICTIM_UID}/a.webp` }],
    refused: { path: `private_notes/${VICTIM_UID}/a.webp` },
  },
};

const IDENTITY = {
  reason: 'the token check itself: reads the bearer token, never a body',
};
const SERVER = {
  reason:
    'server helper: takes the caller, or the client, from the code that calls it',
};
const METRICS = { reason: 'server metrics: no caller' };

identitySuite(supabase, cases, {
  createStripeWebhook: {
    reason: "Stripe's signature decides, there is no user",
  },
  verifyAccessToken: IDENTITY,
  sessionOfClaims: IDENTITY,
  userRoleOf: IDENTITY,
  databaseRoleOf: IDENTITY,
  effectiveTier: SERVER,
  asCaller: SERVER,
  mintCallerToken: SERVER,
  withMemberships: SERVER,
  createAdminClient: SERVER,
  callerById: SERVER,
  visitorOf: SERVER,
  visitorSession: SERVER,
  createSupabaseAuthProvider: SERVER,
  createPostgresAIStores: SERVER,
  anthropicChatLLM: SERVER,
  supabaseEntityPort: SERVER,
  createEntityStore: SERVER,
  crudTargetOf: SERVER,
  createRow: { through: 'createSupabaseCreateEntity' },
  readRow: { through: 'createSupabaseGetEntity' },
  updateRow: { through: 'createSupabaseUpdateEntity' },
  deleteRow: { through: 'createSupabaseDeleteEntity' },
  postgresIdempotencyKeys: SERVER,
  checkRateLimitWithPostgres: SERVER,
  isRateLimitBlocked: SERVER,
  recordOperationMetrics: METRICS,
  getFailureRate: METRICS,
  getOperationCounts: METRICS,
  getSlowOperations: METRICS,
});
