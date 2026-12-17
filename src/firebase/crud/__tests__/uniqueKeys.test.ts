// packages/functions/src/firebase/crud/__tests__/uniqueKeys.test.ts

/**
 * @fileoverview Unique-key checks of the Firestore create / update logic
 * @description Same rule as the Supabase functions and the generated unique index: a
 * soft-deleted document (`REMOVED_STATUS`) is gone and never holds a key; any other does
 * (`already-exists`). In-memory Firestore stub applying the logic's `==` filters.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('firebase-functions/v2', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn() },
}));

/** Stored documents of the in-memory collection, by id. */
let docs = new Map<string, Record<string, unknown>>();

function snapshot(id: string) {
  const data = docs.get(id);
  return { id, exists: data !== undefined, data: () => data, get: (field: string) => data?.[field] };
}

function query(filters: Array<[string, unknown]>): Record<string, unknown> {
  return {
    where: (field: string, _op: string, value: unknown) => query([...filters, [field, value]]),
    get: async () => ({
      docs: [...docs.keys()]
        .filter((id) => filters.every(([field, value]) => docs.get(id)![field] === value))
        .map(snapshot),
    }),
  };
}

const mockDb = {
  collection: () => ({
    ...query([]),
    add: async (data: Record<string, unknown>) => {
      const id = `n${docs.size + 1}`;
      docs.set(id, data);
      return { get: async () => snapshot(id) };
    },
    doc: (id: string) => ({
      get: async () => snapshot(id),
      update: async (patch: Record<string, unknown>) => {
        docs.set(id, { ...docs.get(id), ...patch });
      },
    }),
  }),
};

vi.mock('@donotdev/firebase/server', () => ({
  getFirebaseAdminFirestore: () => mockDb,
}));

// Import AFTER mocks are in place.
import { createSchemas } from '@donotdev/core/server';

import { createEntityLogicFactory } from '../create';
import { updateEntityLogicFactory } from '../update';
import { uniqueCodeEntity } from '@dndev/test-entities';

const schemas = createSchemas(uniqueCodeEntity);
const context = { uid: 'u1', userRole: 'admin', caller: { uid: 'u1', role: 'admin', tier: 'free', memberships: [] }, request: { rawRequest: { get: () => undefined } } } as never;
const create = createEntityLogicFactory('unique_codes', schemas.create as never, schemas.draft as never);
const update = updateEntityLogicFactory('unique_codes', schemas.update as never, schemas.draft as never);

describe('Firestore CRUD functions: unique keys ignore soft-deleted documents', () => {
  beforeEach(() => {
    docs = new Map();
  });

  it('create: a live document holds its key (case-insensitive), a deleted one does not', async () => {
    docs.set('d1', { code: 'abc', status: 'deleted' });
    await expect(create({ payload: { code: 'ABC' } } as never, context)).resolves.toBeDefined();
    await expect(create({ payload: { code: 'Abc' } } as never, context)).rejects.toMatchObject({
      code: 'already-exists',
    });
  });

  it('update: a deleted document never conflicts, a live one does', async () => {
    docs.set('u1', { code: 'mine', status: 'available' });
    docs.set('d1', { code: 'gone', status: 'deleted' });
    docs.set('l1', { code: 'taken', status: 'available' });
    await expect(update({ id: 'u1', payload: { code: 'GONE' } } as never, context)).resolves.toBeDefined();
    await expect(update({ id: 'u1', payload: { code: 'Taken' } } as never, context)).rejects.toMatchObject({
      code: 'already-exists',
    });
  });
});
