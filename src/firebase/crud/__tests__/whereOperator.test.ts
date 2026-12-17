// packages/functions/src/firebase/crud/__tests__/whereOperator.test.ts

/**
 * @fileoverview Firestore has no substring query: the Firebase CRUD functions refuse a
 * `contains` where clause (`unimplemented`, as the client CRUD does) before it reaches
 * `Query.where`; every other operator is passed through. The list and aggregate logic run
 * against a fake Firestore that records the clauses it receives.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('firebase-functions/v2', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn() },
}));

/** The `where` calls Firestore received. */
let received: Array<[string, string, unknown]>;

function query(): Record<string, unknown> {
  return {
    where: (field: string, op: string, value: unknown) => {
      received.push([field, op, value]);
      return query();
    },
    orderBy: () => query(),
    limit: () => query(),
    count: () => ({ get: async () => ({ data: () => ({ count: 0 }) }) }),
    get: async () => ({ docs: [], size: 0 }),
  };
}

vi.mock('@donotdev/firebase/server', () => ({
  getFirebaseAdminFirestore: () => ({ collection: () => query() }),
}));

import { createSchemas, defineEntity } from '@donotdev/core/server';

import { aggregateEntitiesLogicFactory } from '../aggregate';
import { listEntitiesLogicFactory } from '../list';
import { firestoreWhereOp } from '../whereOperator';

const noteEntity = defineEntity({
  name: 'ContainsNote',
  collection: 'contains_notes',
  access: { read: 'user' },
  fields: {
    body: { name: 'body', label: 'body', type: 'text', visibility: 'user' },
    amount: { name: 'amount', label: 'amount', type: 'number', visibility: 'user' },
    status: { name: 'status', label: 'status', type: 'select', visibility: 'user' },
  },
});

const admin = { uid: 'admin-1', userRole: 'admin', caller: { uid: 'admin-1', role: 'admin', tier: 'free', memberships: [] }, request: { rawRequest: { get: () => undefined } } } as never;

beforeEach(() => {
  received = [];
});

describe('firestoreWhereOp', () => {
  it('refuses contains (unimplemented), naming the field', () => {
    expect(() => firestoreWhereOp('body', 'contains')).toThrow(
      expect.objectContaining({ code: 'unimplemented', details: { field: 'body', operator: 'contains' } })
    );
  });

  it('passes every other operator through', () => {
    expect(firestoreWhereOp('amount', '>=')).toBe('>=');
    expect(firestoreWhereOp('status', 'not-in')).toBe('not-in');
    expect(firestoreWhereOp('tags', 'array-contains')).toBe('array-contains');
  });
});

describe('Firebase CRUD reads', () => {
  it('list refuses a contains clause before Firestore sees it', async () => {
    const list = listEntitiesLogicFactory(
      noteEntity.collection,
      createSchemas(noteEntity).get as never,
      undefined,
      undefined,
      false,
      noteEntity
    );
    await expect(list({ where: [['body', 'contains', 'a']] }, admin)).rejects.toMatchObject({ code: 'unimplemented' });
    expect(received.some(([, op]) => op === 'contains')).toBe(false);
  });

  it('aggregate refuses a contains clause before Firestore sees it', async () => {
    const aggregate = aggregateEntitiesLogicFactory(
      noteEntity.collection,
      createSchemas(noteEntity).get as never,
      { metrics: [{ field: '*', operation: 'count', as: 'total' }] },
      noteEntity
    );
    await expect(aggregate({ where: [['body', 'contains', 'a']] }, admin)).rejects.toMatchObject({ code: 'unimplemented' });
    expect(received.some(([, op]) => op === 'contains')).toBe(false);
  });
});
