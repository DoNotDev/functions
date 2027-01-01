/**
 * @fileoverview Unit tests of whose subscription the Supabase billing functions act on: the
 * caller's own without `userId`, another user's for an admin only, refused before any Stripe
 * or claims access otherwise.
 */

import * as v from 'valibot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Run = (
  data: Record<string, unknown>,
  ctx: { uid: string; userRole: string }
) => Promise<unknown>;

const { created, getUserById } = vi.hoisted(() => ({
  created: { schema: null as unknown, run: null as unknown },
  getUserById: vi.fn(),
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

import { createCancelSubscription } from '../billing/cancelSubscription.js';
import { createChangePlan } from '../billing/changePlan.js';
import { createCustomerPortal } from '../billing/createCustomerPortal.js';
import { createRefreshSubscriptionStatus } from '../billing/refreshSubscriptionStatus.js';

const PLAN = { newPriceId: 'price_1', billingConfigKey: 'pro' };
const BILLING_CONFIG = {
  pro: {
    type: 'StripeSubscription',
    name: 'Pro',
    price: 1000,
    currency: 'EUR',
    priceId: 'price_1',
    tier: 'pro',
    duration: '1month',
  },
} as unknown as Parameters<typeof createChangePlan>[0];

const HANDLERS = [
  ['cancel', createCancelSubscription, {}],
  ['change plan', () => createChangePlan(BILLING_CONFIG), PLAN],
  ['customer portal', createCustomerPortal, {}],
  ['refresh', createRefreshSubscriptionStatus, {}],
] as const;

describe.each(HANDLERS)('Supabase billing: %s', (_name, create, body) => {
  let run: Run;

  beforeEach(() => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_unit');
    getUserById.mockReset();
    getUserById.mockResolvedValue({
      data: { user: { app_metadata: {} } },
      error: null,
    });
    create();
    run = created.run as Run;
  });
  afterEach(() => vi.unstubAllEnvs());

  it('accepts a body without userId', () => {
    const schema = created.schema as v.GenericSchema;
    expect(v.safeParse(schema, body).success).toBe(true);
  });

  it("acts on the caller's own subscription", async () => {
    await expect(run(body, { uid: 'me', userRole: 'user' })).rejects.toThrow();
    expect(getUserById).toHaveBeenCalledWith('me');
  });

  it("refuses another user's subscription", async () => {
    await expect(
      run({ ...body, userId: 'victim' }, { uid: 'me', userRole: 'user' })
    ).rejects.toMatchObject({ code: 'permission-denied' });
    expect(getUserById).not.toHaveBeenCalled();
  });

  it("lets an admin act on another user's subscription", async () => {
    await expect(
      run({ ...body, userId: 'member' }, { uid: 'boss', userRole: 'admin' })
    ).rejects.toThrow();
    expect(getUserById).toHaveBeenCalledWith('member');
  });
});
