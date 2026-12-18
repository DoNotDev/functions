/**
 * @fileoverview Unit tests of site visitors (`visitorOf`, `visitorSession`): no site key is no
 * visitor; a known key binds the request to its tenant with the widget's visitor id (a new one
 * when missing or malformed); an unknown key is refused.
 */

import { describe, expect, it, vi } from 'vitest';

import { SITE_KEY_HEADER, VISITOR_ID_HEADER, visitorOf, visitorSession } from '../visitor.js';

const VISITOR = '0b0e4a5e-1c2d-4e3f-8a9b-0c1d2e3f4a5b';
const LIMIT = { maxAttempts: 50, windowMs: 60_000, blockDurationMs: 60_000 };
const resolveSiteKey = vi.fn(async (key: string, _origin: string | null) => (key === 'site-a' ? 'tenant-a' : null));
const options = { resolveSiteKey, rateLimit: LIMIT };

describe('visitorOf', () => {
  it('no site key: no visitor (a plain guest), the resolver not called', async () => {
    resolveSiteKey.mockClear();
    expect(await visitorOf(new Headers(), options)).toBeNull();
    expect(resolveSiteKey).not.toHaveBeenCalled();
  });

  it("a known key: a visitor of its tenant, with the widget's id", async () => {
    const headers = new Headers({ [SITE_KEY_HEADER]: ' site-a ', [VISITOR_ID_HEADER]: VISITOR });
    expect(await visitorOf(headers, options)).toEqual(visitorSession('tenant-a', VISITOR));
  });

  it("the lookup gets the page's origin, null without one", async () => {
    resolveSiteKey.mockClear();
    await visitorOf(new Headers({ [SITE_KEY_HEADER]: 'site-a', origin: 'https://shop.example' }), options);
    await visitorOf(new Headers({ [SITE_KEY_HEADER]: 'site-a' }), options);
    expect(resolveSiteKey.mock.calls).toEqual([['site-a', 'https://shop.example'], ['site-a', null]]);
  });

  it('a malformed visitor id is replaced by a new one', async () => {
    const session = await visitorOf(new Headers({ [SITE_KEY_HEADER]: 'site-a', [VISITOR_ID_HEADER]: "x' or 1=1" }), options);
    expect(session?.caller.visitor?.visitorId).toMatch(/^[0-9a-f-]{36}$/);
    expect(session?.caller.visitor?.visitorId).not.toBe("x' or 1=1");
  });

  it('an unknown key is refused', async () => {
    await expect(visitorOf(new Headers({ [SITE_KEY_HEADER]: 'nope' }), options)).rejects.toThrow('Unknown site key');
  });
});

describe('visitorSession', () => {
  it('guest rights bound to the tenant: no uid, the tenant in app_metadata', () => {
    expect(visitorSession('t1', 'v1')).toEqual({
      caller: { uid: null, role: 'guest', tier: 'free', memberships: [], visitor: { tenantId: 't1', visitorId: 'v1' } },
      appMetadata: { tenant_id: 't1' },
    });
  });
});
