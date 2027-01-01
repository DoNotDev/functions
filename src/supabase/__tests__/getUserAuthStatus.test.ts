/**
 * @fileoverview A ban that has ended no longer reports the account as disabled
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import { expect, it, vi } from 'vitest';

const { getUserById } = vi.hoisted(() => ({ getUserById: vi.fn() }));
vi.mock('../baseFunction.js', () => ({
  createSupabaseHandler: (_name: string, _schema: unknown, run: unknown) => run,
}));
vi.mock('../serviceClient.js', () => ({
  createAdminClient: () => ({ auth: { admin: { getUserById } } }),
}));

import { createGetUserAuthStatus } from '../auth/getUserAuthStatus.js';

it.each([
  [undefined, false],
  [new Date(Date.now() - 60_000).toISOString(), false],
  [new Date(Date.now() + 60_000).toISOString(), true],
])('banned until %s: disabled %s', async (banned_until, disabled) => {
  getUserById.mockResolvedValue({
    data: { user: { id: 'u1', banned_until } },
    error: null,
  });
  const run = createGetUserAuthStatus() as unknown as (
    data: unknown,
    ctx: { uid: string }
  ) => Promise<unknown>;
  expect(await run({}, { uid: 'u1' })).toMatchObject({ disabled });
});
