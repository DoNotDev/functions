import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterAll,
} from 'vitest';

vi.mock('stripe', () => ({
  default: vi.fn(),
}));
vi.mock('@donotdev/firebase/server', () => ({
  getFirebaseAdminAuth: vi.fn(),
  getFirebaseAdminFirestore: vi.fn(),
  initFirebaseAdmin: vi.fn(),
}));
vi.mock('@donotdev/core/server', async (importOriginal) => {
  const original = await importOriginal<typeof import('@donotdev/core/server')>();
  class DoNotDevError extends Error {
    code: string;
    details: any;
    constructor(message: string, code: string = 'internal', opts?: any) {
      super(message);
      this.name = 'DoNotDevError';
      this.code = code;
      this.details = opts?.details;
    }
    toString() {
      return `DoNotDevError [${this.code}]: ${this.message}`;
    }
  }
  return { ...original, DoNotDevError };
});
vi.mock('../utils/internal/auth.js', () => ({
  assertAuthenticated: vi.fn((uid: string) => uid),
  assertAdmin: vi.fn((uid: string) => Promise.resolve(uid)),
}));

import {
  DoNotDevError,
  USER_ROLES,
  overrideUserRoles,
} from '@donotdev/core/server';

import { validateStripeEnvironment } from '../billing/stripeClient';
import {
  getUserRole,
  createSuccessResponse,
  createErrorResponse,
} from '../utils';

describe('getUserRole', () => {
  it('returns "guest" when auth is null', () => {
    expect(getUserRole(null)).toBe('guest');
  });

  it('returns "guest" when auth is undefined', () => {
    expect(getUserRole(undefined)).toBe('guest');
  });

  it('returns "guest" when auth.uid is missing', () => {
    expect(getUserRole({})).toBe('guest');
    expect(getUserRole({ uid: '' })).toBe('guest');
  });

  it('returns "super" when token.role is "super"', () => {
    expect(getUserRole({ uid: 'u1', token: { role: 'super' } })).toBe('super');
  });

  it('returns "admin" when token.role is "admin"', () => {
    expect(getUserRole({ uid: 'u1', token: { role: 'admin' } })).toBe('admin');
  });

  it('returns "super" via legacy isSuper flag', () => {
    expect(getUserRole({ uid: 'u1', token: { isSuper: true } })).toBe('super');
  });

  it('returns "admin" via legacy isAdmin flag', () => {
    expect(getUserRole({ uid: 'u1', token: { isAdmin: true } })).toBe('admin');
  });

  it('returns "user" for authenticated user without special claims', () => {
    expect(getUserRole({ uid: 'u1', token: {} })).toBe('user');
  });

  it('returns "user" when token is missing', () => {
    expect(getUserRole({ uid: 'u1' })).toBe('user');
  });

  it('takes the highest of the role and the legacy flags, like the browser', () => {
    expect(
      getUserRole({ uid: 'u1', token: { role: 'admin', isSuper: true } })
    ).toBe('super');
  });

  it('REGRESSION: keeps a role of the app and follows overrideUserRoles', () => {
    expect(getUserRole({ uid: 'u1', token: { role: 'editor' } })).toBe('editor');
    const standard = { ...USER_ROLES };
    overrideUserRoles({ GUEST: 'visitor', ADMIN: 'moderator' });
    try {
      expect(getUserRole({ uid: 'u1', token: { role: 'moderator' } })).toBe('moderator');
      expect(getUserRole({ uid: 'u1', token: { isAdmin: true } })).toBe('moderator');
      expect(getUserRole(null)).toBe('visitor');
    } finally {
      overrideUserRoles(standard);
    }
  });
});

describe('createSuccessResponse', () => {
  it('wraps data in success envelope', () => {
    const result = createSuccessResponse({ id: '123' });

    expect(result).toEqual({ success: true, data: { id: '123' } });
  });

  it('handles null data', () => {
    const result = createSuccessResponse(null);

    expect(result).toEqual({ success: true, data: null });
  });

  it('handles array data', () => {
    const result = createSuccessResponse([1, 2, 3]);

    expect(result).toEqual({ success: true, data: [1, 2, 3] });
  });
});

describe('createErrorResponse', () => {
  it('formats DoNotDevError with code and details', () => {
    const error = new DoNotDevError('Bad input', 'invalid-argument', {
      details: { field: 'email' },
    });
    const result = createErrorResponse(error);

    expect(result.success).toBe(false);
    expect(result.error.code).toBe('invalid-argument');
    expect(result.error.message).toBe('Bad input');
    expect(result.error.details).toEqual({ field: 'email' });
  });

  it('formats generic Error as internal', () => {
    const result = createErrorResponse(new Error('oops'));

    expect(result.success).toBe(false);
    expect(result.error.code).toBe('internal');
    expect(result.error.message).toBe('oops');
  });

  it('formats non-Error as internal with generic message', () => {
    const result = createErrorResponse('some string');

    expect(result.success).toBe(false);
    expect(result.error.code).toBe('internal');
    expect(result.error.message).toBe('An unexpected error occurred');
  });

  it('formats null as internal with generic message', () => {
    const result = createErrorResponse(null);

    expect(result.success).toBe(false);
    expect(result.error.code).toBe('internal');
    expect(result.error.message).toBe('An unexpected error occurred');
  });
});

describe('validateStripeEnvironment', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.STRIPE_SECRET_KEY;
  });

  afterAll(() => {
    process.env = { ...originalEnv };
  });

  it('throws when STRIPE_SECRET_KEY is missing', () => {
    expect(() => validateStripeEnvironment()).toThrow(
      'Missing STRIPE_SECRET_KEY'
    );
  });

  it('does not throw when STRIPE_SECRET_KEY is set', () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_123';

    expect(() => validateStripeEnvironment()).not.toThrow();
  });
});
