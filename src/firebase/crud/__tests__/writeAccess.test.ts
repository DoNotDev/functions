// packages/functions/src/firebase/crud/__tests__/writeAccess.test.ts

/**
 * @fileoverview Firebase CRUD functions run the shared write check (core/schemas
 * crud/access): role per operation, row owner below admin, each written field's `editable`
 * rule. The admin SDK bypasses the database rules, so these functions are the only
 * enforcement. The logic factories are called directly with a fake Firestore.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('firebase-functions/v2', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn() },
}));

type Doc = Record<string, unknown>;

/** In-memory Firestore: one collection of documents by id. */
let docs: Map<string, Doc>;
const writes = { added: [] as Doc[], updated: [] as string[], deleted: [] as string[], txSet: 0, txUpdate: 0, txDelete: 0 };
let nextId = 0;

const docRef = (id: string) => ({
  id,
  get: async () => ({ exists: docs.has(id), id, data: () => docs.get(id) }),
  update: async (data: Doc) => {
    writes.updated.push(id);
    docs.set(id, { ...docs.get(id), ...data });
  },
  delete: async () => {
    writes.deleted.push(id);
    docs.delete(id);
  },
});
const mockDb = {
  collection: () => ({
    doc: (id?: string) => docRef(id ?? `minted-${++nextId}`),
    add: async (data: Doc) => {
      const id = `added-${++nextId}`;
      writes.added.push(data);
      docs.set(id, data);
      return docRef(id);
    },
    where: () => ({ get: async () => ({ docs: [] }) }),
  }),
  getAll: async (...refs: { id: string }[]) =>
    refs.map((ref) => ({ id: ref.id, exists: docs.has(ref.id), data: () => docs.get(ref.id) })),
  runTransaction: async (fn: (tx: unknown) => Promise<unknown>) =>
    fn({
      set: () => void writes.txSet++,
      update: () => void writes.txUpdate++,
      delete: () => void writes.txDelete++,
    }),
};

vi.mock('@donotdev/firebase/server', () => ({
  getFirebaseAdminFirestore: () => mockDb,
}));

import { createSchemas } from '@donotdev/core/server';
import { contractNoteEntity } from '@dndev/test-entities';

import { bulkEntityLogicFactory } from '../bulk';
import { createEntityLogicFactory } from '../create';
import { deleteEntityLogicFactory } from '../delete';
import { updateEntityLogicFactory } from '../update';

const schemas = createSchemas(contractNoteEntity);
const COLLECTION = contractNoteEntity.collection;

const ctxOf = (userRole: string, uid: string) =>
  ({
    uid,
    userRole,
    caller: { uid: userRole === 'guest' ? null : uid, role: userRole, tier: 'free', memberships: [] },
    request: { rawRequest: { get: () => undefined } },
  }) as never;
const owner = ctxOf('user', 'owner-1');
const stranger = ctxOf('user', 'other-1');
const admin = ctxOf('admin', 'admin-1');
const guest = ctxOf('guest', 'guest');

const create = createEntityLogicFactory(COLLECTION, schemas.create as never, schemas.draft as never);
const update = updateEntityLogicFactory(COLLECTION, schemas.update as never, schemas.draft as never);
const remove = deleteEntityLogicFactory(COLLECTION);
const bulk = bulkEntityLogicFactory(
  COLLECTION,
  schemas.create as never,
  schemas.draft as never,
  schemas.update as never,
  { create: 'guest', update: 'user', delete: 'user' }
);

beforeEach(() => {
  docs = new Map<string, Doc>([
    ['r1', { createdById: 'owner-1', body: 'a', status: 'available' }],
    ['r2', { createdById: 'other-1', body: 'b', status: 'available' }],
  ]);
  writes.added.length = 0;
  writes.updated.length = 0;
  writes.deleted.length = 0;
  writes.txSet = writes.txUpdate = writes.txDelete = 0;
});

describe('factory entity resolution', () => {
  it('throws at creation when no entity is registered for the collection', () => {
    expect(() => deleteEntityLogicFactory('no_such_collection')).toThrow(
      /No entity registered for collection 'no_such_collection'/
    );
  });
});

describe('create', () => {
  it('a guest creates with an open field and a create-only field', async () => {
    await expect(create({ payload: { body: 'x', createOnly: 'once' } }, guest)).resolves.toBeDefined();
    expect(writes.added).toHaveLength(1);
  });

  it('refuses a field above the caller role, an unset value passes', async () => {
    await expect(create({ payload: { adminNote: 'x' } }, owner)).rejects.toMatchObject({
      code: 'permission-denied',
      details: { collection: COLLECTION, op: 'create', reason: 'field', field: 'adminNote', rule: 'admin' },
    });
    await expect(create({ payload: { program: 'x' } }, owner)).rejects.toMatchObject({
      details: { field: 'program' },
    });
    await expect(create({ payload: { body: 'x', adminNote: null } }, owner)).resolves.toBeDefined();
    expect(writes.added).toHaveLength(1);
  });

  it('an admin writes admin fields, not super fields', async () => {
    await expect(create({ payload: { adminNote: 'x' } }, admin)).resolves.toBeDefined();
    await expect(create({ payload: { superNote: 'x' } }, admin)).rejects.toMatchObject({
      details: { field: 'superNote', rule: 'super' },
    });
  });
});

describe('update', () => {
  it('the owner updates, a non-owner is refused (reason audience: the owner rule is part of it)', async () => {
    await expect(update({ id: 'r1', payload: { body: 'new' } }, owner)).resolves.toBeDefined();
    await expect(update({ id: 'r1', payload: { body: 'new' } }, stranger)).rejects.toMatchObject({
      code: 'permission-denied',
      details: { collection: COLLECTION, op: 'update', reason: 'audience' },
    });
    expect(writes.updated).toEqual(['r1']);
  });

  it('a user cannot set adminNote, createOnly or program; userNote passes', async () => {
    for (const field of ['adminNote', 'createOnly', 'program']) {
      await expect(update({ id: 'r1', payload: { [field]: 'x' } }, owner)).rejects.toMatchObject({
        code: 'permission-denied',
        details: { reason: 'field', field },
      });
    }
    await expect(update({ id: 'r1', payload: { userNote: 'x' } }, owner)).resolves.toBeDefined();
  });

  it('an admin changes everything except super fields', async () => {
    const payload = { adminNote: 'a', createOnly: 'c', program: 'p', body: 'b2' };
    await expect(update({ id: 'r2', payload }, admin)).resolves.toBeDefined();
    await expect(update({ id: 'r2', payload: { superNote: 's' } }, admin)).rejects.toMatchObject({
      details: { field: 'superNote' },
    });
  });
});

describe('delete', () => {
  it('the owner deletes, a non-owner is refused, a missing document is not-found', async () => {
    await expect(remove({ id: 'r1' }, owner)).resolves.toEqual({ success: true });
    await expect(remove({ id: 'r2' }, owner)).rejects.toMatchObject({
      code: 'permission-denied',
      details: { op: 'delete', reason: 'audience' },
    });
    await expect(remove({ id: 'zz' }, owner)).rejects.toMatchObject({ code: 'not-found' });
    expect(writes.deleted).toEqual(['r1']);
  });

  it('an admin deletes any document', async () => {
    await expect(remove({ id: 'r2' }, admin)).resolves.toEqual({ success: true });
    expect(writes.deleted).toEqual(['r2']);
  });

  it('a non-owner is refused too', async () => {
    await expect(remove({ id: 'r1' }, stranger)).rejects.toMatchObject({ details: { reason: 'audience' } });
    expect(writes.deleted).toEqual([]);
  });
});

describe('bulk', () => {
  it('a refused row rejects the whole atomic request, nothing written', async () => {
    await expect(
      bulk({ inserts: [{ body: 'ok' }], updates: [{ id: 'r1', patch: { adminNote: 'x' } }] }, owner)
    ).rejects.toMatchObject({
      code: 'permission-denied',
      details: { op: 'update', reason: 'field', field: 'adminNote' },
    });
    expect(writes.txSet + writes.txUpdate + writes.txDelete).toBe(0);
  });

  it('refuses a non-owner update and a non-owner delete', async () => {
    await expect(bulk({ updates: [{ id: 'r2', patch: { body: 'x' } }] }, owner)).rejects.toMatchObject({
      details: { op: 'update', reason: 'audience' },
    });
    await expect(bulk({ deletes: ['r2'] }, owner)).rejects.toMatchObject({
      details: { op: 'delete', reason: 'audience' },
    });
    expect(writes.txSet + writes.txUpdate + writes.txDelete).toBe(0);
  });

  it('allowed rows write in one transaction', async () => {
    await expect(
      bulk(
        {
          inserts: [{ body: 'ok', createOnly: 'once' }],
          updates: [{ id: 'r1', patch: { userNote: 'u' } }],
          deletes: [],
        },
        owner
      )
    ).resolves.toMatchObject({ updatedIds: ['r1'] });
    expect(writes.txSet).toBe(1);
    expect(writes.txUpdate).toBe(1);
  });
});
