/**
 * @fileoverview Unit tests of `callerOfAuth`: the core caller of a Firebase callable, from its
 * ID token (role claim, effective tier of the `subscription` claim, no memberships); no auth is
 * a guest.
 */

import { describe, expect, it } from 'vitest';

import { callerOfAuth } from '../../baseFunction';

const AT = new Date('2026-12-15T12:00:00Z');
const UPDATED = '2026-12-01T00:00:00Z';

describe('callerOfAuth', () => {
  it('no auth: a guest', () => {
    expect(callerOfAuth(undefined, AT)).toEqual({ uid: null, role: 'guest', tier: 'free', memberships: [] });
  });

  it('a user: its role claim and the tier of an active, unexpired subscription', () => {
    const token = { role: 'admin', subscription: { tier: 'pro', status: 'active', subscriptionEnd: '2027-01-01T00:00:00Z', updatedAt: UPDATED } };
    expect(callerOfAuth({ uid: 'u1', token }, AT)).toEqual({ uid: 'u1', role: 'admin', tier: 'pro', memberships: [] });
  });

  it('an expired, inactive or malformed subscription grants the free tier', () => {
    const expired = { subscription: { tier: 'pro', status: 'active', subscriptionEnd: '2026-01-01T00:00:00Z', updatedAt: UPDATED } };
    const canceled = { subscription: { tier: 'pro', status: 'canceled', subscriptionEnd: null, updatedAt: UPDATED } };
    const malformed = { subscription: 'pro' };
    for (const token of [expired, canceled, malformed]) {
      expect(callerOfAuth({ uid: 'u1', token }, AT)).toMatchObject({ role: 'user', tier: 'free' });
    }
  });
});
