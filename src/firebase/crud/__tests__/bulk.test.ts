import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('firebase-functions/v2', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    log: vi.fn(),
  },
}));

interface MockRef {
  id: string;
}

const txCalls: Array<
  | { op: 'set'; ref: MockRef; data: any }
  | { op: 'update'; ref: MockRef; data: any; precondition?: unknown }
  | { op: 'delete'; ref: MockRef; precondition?: unknown }
> = [];

let mintedIdCounter = 0;
let runTransactionInvocations = 0;
let simulateRollback: Error | null = null;

const mockDocRef = (id?: string): MockRef => {
  if (id) return { id };
  mintedIdCounter += 1;
  return { id: `minted-${mintedIdCounter}` };
};

/** Documents of the collection a unique-key query finds, by field equality. */
let keyedDocs: Record<string, Record<string, unknown>> = {};
const mockQuery = (where: [string, unknown][] = []): Record<string, unknown> => ({
  where: (field: string, _op: string, value: unknown) => mockQuery([...where, [field, value]]),
  get: async () => ({
    docs: Object.entries(keyedDocs)
      .filter(([, data]) => where.every(([field, value]) => data[field] === value))
      .map(([id, data]) => ({ id, get: (field: string) => data[field] })),
  }),
});

const mockCollection = () => ({
  ...mockQuery(),
  doc: (id?: string) => mockDocRef(id),
});

const tx = {
  set: vi.fn((ref: MockRef, data: any) => {
    txCalls.push({ op: 'set', ref, data });
  }),
  update: vi.fn((ref: MockRef, data: any, precondition?: unknown) => {
    txCalls.push({ op: 'update', ref, data, ...(precondition ? { precondition } : {}) });
  }),
  delete: vi.fn((ref: MockRef, precondition?: unknown) => {
    txCalls.push({ op: 'delete', ref, ...(precondition ? { precondition } : {}) });
  }),
};

/** Stored rows read before validation (status rule); every id exists unless listed in `missingIds`. */
let storedRows: Record<string, Record<string, unknown>> = {};
const missingIds = new Set<string>();

const mockDb = {
  collection: vi.fn(() => mockCollection()),
  getAll: vi.fn(async (...refs: MockRef[]) =>
    refs.map((ref) => ({
      id: ref.id,
      exists: !missingIds.has(ref.id),
      updateTime: `read-${ref.id}`,
      data: () => storedRows[ref.id] ?? { status: 'available' },
    }))
  ),
  runTransaction: vi.fn(async (fn: (t: typeof tx) => Promise<any>) => {
    runTransactionInvocations += 1;
    if (simulateRollback) {
      try {
        await fn(tx);
      } catch {
      }
      throw simulateRollback;
    }
    return fn(tx);
  }),
};

vi.mock('@donotdev/firebase/server', () => ({
  getFirebaseAdminFirestore: () => mockDb,
}));

import { BulkCollisionError, createSchemas, defineEntity } from '@donotdev/core/server';

import { bulkEntityLogicFactory } from '../bulk';

import * as v from 'valibot';
import { contactEntity } from '@dndev/test-entities';


const createSchema = v.object({
  name: v.string(),
});
const updateSchema = v.object({
  name: v.optional(v.string()),
});

const access = {
  create: 'user' as const,
  update: 'user' as const,
  delete: 'user' as const,
};

const callerOf = (role: 'user' | 'admin') => ({ uid: 'tester-uid', role, tier: 'free', memberships: [] });

const ctx = {
  uid: 'tester-uid',
  userRole: 'admin' as const,
  caller: callerOf('admin'),
  request: {} as any,
};

const COLLECTION = 'cars';

/** Entity of the tests' collection: the write check resolves its rules (these tests are not about ownership). */
const bulkEntity = defineEntity({
  name: 'BulkCar',
  collection: 'bulk_cars',
  access: { create: 'user', read: 'user', update: 'user', delete: 'user' },
  ownership: { ownerFields: ['createdById'] },
  fields: {
    name: { name: 'name', label: 'Name', type: 'text', visibility: 'user' },
  },
});

function resetState() {
  txCalls.length = 0;
  mintedIdCounter = 0;
  runTransactionInvocations = 0;
  simulateRollback = null;
  storedRows = {};
  keyedDocs = {};
  missingIds.clear();
  tx.set.mockClear();
  tx.update.mockClear();
  tx.delete.mockClear();
  mockDb.collection.mockClear();
  mockDb.runTransaction.mockClear();
}


describe('bulkEntityLogicFactory', () => {
  beforeEach(resetState);

  it('happy path: 2 inserts + 1 update + 1 delete preserves input order', async () => {
    const logic = bulkEntityLogicFactory(
      COLLECTION,
      createSchema,
      createSchema,
      updateSchema,
      access,
      bulkEntity
    );

    const result = await logic(
      {
        inserts: [{ name: 'Alpha' }, { name: 'Beta' }],
        updates: [{ id: 'u1', patch: { name: 'Updated' } }],
        deletes: ['d1'],
      },
      ctx
    );

    expect(runTransactionInvocations).toBe(1);

    expect(result.insertedIds).toEqual(['minted-1', 'minted-2']);
    expect(result.updatedIds).toEqual(['u1']);
    expect(result.deletedIds).toEqual(['d1']);

    expect(txCalls.map((c) => c.op)).toEqual([
      'set',
      'set',
      'update',
      'delete',
    ]);

    const insertCalls = txCalls.filter((c) => c.op === 'set');
    for (const call of insertCalls) {
      expect(call.data.createdById).toBe('tester-uid');
      expect(call.data.updatedById).toBe('tester-uid');
      expect(call.data.status).toBeDefined();
    }

    const updateCall = txCalls.find((c) => c.op === 'update') as {
      data: any;
    };
    expect(updateCall.data.updatedById).toBe('tester-uid');
  });

  it('empty bulk returns zeroed response without opening a transaction', async () => {
    const logic = bulkEntityLogicFactory(
      COLLECTION,
      createSchema,
      createSchema,
      updateSchema,
      access,
      bulkEntity
    );

    const result = await logic({}, ctx);

    expect(result).toEqual({
      insertedIds: [],
      updatedIds: [],
      deletedIds: [],
    });
    expect(runTransactionInvocations).toBe(0);
    expect(mockDb.collection).not.toHaveBeenCalled();
  });

  it('empty bulk is idempotent across repeated calls', async () => {
    const logic = bulkEntityLogicFactory(
      COLLECTION,
      createSchema,
      createSchema,
      updateSchema,
      access,
      bulkEntity
    );

    const first = await logic({}, ctx);
    const second = await logic({ inserts: [], updates: [], deletes: [] }, ctx);

    expect(first).toEqual(second);
    expect(runTransactionInvocations).toBe(0);
  });

  it('rejects with BulkCollisionError when id is in updates AND deletes', async () => {
    const logic = bulkEntityLogicFactory(
      COLLECTION,
      createSchema,
      createSchema,
      updateSchema,
      access,
      bulkEntity
    );

    await expect(
      logic(
        {
          updates: [{ id: 'shared', patch: { name: 'X' } }],
          deletes: ['shared'],
        },
        ctx
      )
    ).rejects.toBeInstanceOf(BulkCollisionError);

    expect(runTransactionInvocations).toBe(0);
    expect(txCalls.length).toBe(0);
  });

  it('rejects insert that fails createSchema without opening a transaction', async () => {
    const logic = bulkEntityLogicFactory(
      COLLECTION,
      createSchema,
      createSchema,
      updateSchema,
      access,
      bulkEntity
    );

    await expect(
      logic(
        {
          inserts: [{ bogus: 'field' } as any],
        },
        ctx
      )
    ).rejects.toThrow(/Validation failed/);

    expect(runTransactionInvocations).toBe(0);
    expect(txCalls.length).toBe(0);
  });

  it('fails on ACL — caller lacks delete access and request contains deletes', async () => {
    const strictAccess = {
      create: 'user' as const,
      update: 'user' as const,
      delete: 'admin' as const,
    };
    const logic = bulkEntityLogicFactory(
      COLLECTION,
      createSchema,
      createSchema,
      updateSchema,
      strictAccess,
      bulkEntity
    );

    await expect(
      logic(
        {
          inserts: [{ name: 'OK' }],
          deletes: ['d1'],
        },
        { ...ctx, userRole: 'user' as const, caller: callerOf('user') }
      )
    ).rejects.toThrow(/Access denied for bulk delete/);

    expect(runTransactionInvocations).toBe(0);
    expect(txCalls.length).toBe(0);
  });

  it('allows inserts-only when caller has create but not delete access', async () => {
    const strictAccess = {
      create: 'user' as const,
      update: 'user' as const,
      delete: 'admin' as const,
    };
    const logic = bulkEntityLogicFactory(
      COLLECTION,
      createSchema,
      createSchema,
      updateSchema,
      strictAccess,
      bulkEntity
    );

    const result = await logic({ inserts: [{ name: 'Alpha' }] }, ctx);

    expect(result.insertedIds).toHaveLength(1);
    expect(result.deletedIds).toEqual([]);
    expect(runTransactionInvocations).toBe(1);
  });

  it('propagates transaction rollback errors (no partial writes surfaced)', async () => {
    const logic = bulkEntityLogicFactory(
      COLLECTION,
      createSchema,
      createSchema,
      updateSchema,
      access,
      bulkEntity
    );

    simulateRollback = new Error('Firestore transaction aborted');

    await expect(
      logic(
        {
          inserts: [{ name: 'Alpha' }],
        },
        ctx
      )
    ).rejects.toThrow('Firestore transaction aborted');

    expect(runTransactionInvocations).toBe(1);
  });
});

describe('bulkEntityLogicFactory — status rule on the stored row', () => {
  const schemas = createSchemas(contactEntity);
  const logic = () =>
    bulkEntityLogicFactory(COLLECTION, schemas.create as never, schemas.draft as never, schemas.update as never, access, bulkEntity);

  beforeEach(() => {
    resetState();
  });

  it('edit of a stored draft without a status is a draft write (empty required field accepted)', async () => {
    storedRows = { c1: { name: 'Ana', status: 'draft' } };
    await expect(logic()({ updates: [{ id: 'c1', patch: { name: null } }] }, ctx)).resolves.toMatchObject({ updatedIds: ['c1'] });
    storedRows = { c1: { name: 'Ana', status: 'available' } };
    await expect(logic()({ updates: [{ id: 'c1', patch: { name: null } }] }, ctx)).rejects.toMatchObject({ code: 'invalid-argument' });
  });

  it('publishing a draft through a status-only patch checks the whole stored row', async () => {
    storedRows = { c1: { status: 'draft' } };
    await expect(logic()({ updates: [{ id: 'c1', patch: { status: 'available' } }] }, ctx)).rejects.toMatchObject({ code: 'invalid-argument' });
    expect(runTransactionInvocations).toBe(0);
    storedRows = { c1: { name: 'Ana', status: 'draft' } };
    await logic()({ updates: [{ id: 'c1', patch: { status: 'available' } }] }, ctx);
    const updateCall = txCalls.find((c) => c.op === 'update') as { data: Record<string, unknown> };
    expect(updateCall.data.status).toBe('available');
    expect(updateCall.data).not.toHaveProperty('name');
  });

  it('rejects an update of a missing row before opening the transaction', async () => {
    missingIds.add('gone');
    await expect(logic()({ updates: [{ id: 'gone', patch: { name: 'X' } }] }, ctx)).rejects.toMatchObject({ code: 'not-found' });
    expect(runTransactionInvocations).toBe(0);
  });
});

const codeEntity = defineEntity({
  name: 'BulkCode',
  collection: 'bulk_codes',
  access: { create: 'user', read: 'user', update: 'admin', delete: 'admin' },
  uniqueKeys: [{ fields: ['code'], skipForDrafts: true }],
  fields: {
    code: { name: 'code', label: 'Code', type: 'text', visibility: 'user' },
    note: { name: 'note', label: 'Note', type: 'text', visibility: 'user' },
  },
});

describe('bulk: unique keys and rows changed meanwhile', () => {
  beforeEach(resetState);
  const { create, draft, update } = createSchemas(codeEntity);
  const logic = bulkEntityLogicFactory(codeEntity.collection, create, draft, update, access, codeEntity);
  const stored = (rows: Record<string, Record<string, unknown>>) => {
    storedRows = rows;
    keyedDocs = rows;
  };

  it('stores the key lowercased and refuses one another document holds', async () => {
    await logic({ inserts: [{ code: 'NEW' }] } as never, ctx);
    expect(txCalls[0]).toMatchObject({ op: 'set', data: { code: 'new' } });
    stored({ a: { code: 'abc', status: 'available' } });
    await expect(logic({ inserts: [{ code: 'ABC' }] } as never, ctx)).rejects.toMatchObject({
      code: 'already-exists',
      details: { fields: ['code'], existingId: 'a' },
    });
    expect(runTransactionInvocations).toBe(1);
  });

  it('refuses two rows of the bulk with one key, whichever way they are sent', async () => {
    const refused = { code: 'already-exists' };
    await expect(logic({ inserts: [{ code: 'x' }, { code: 'X' }] } as never, ctx)).rejects.toMatchObject(refused);
    stored({ a: { code: 'abc', status: 'available' } });
    await expect(
      logic({ inserts: [{ code: 'abc' }], updates: [{ id: 'a', patch: { note: 'n' } }] } as never, ctx)
    ).rejects.toMatchObject(refused);
  });

  it('lets a key move: freed by a delete or an update of the same bulk, swapped, or held by a removed row or a draft', async () => {
    stored({
      a: { code: 'one', status: 'available' },
      b: { code: 'two', status: 'available' },
      c: { code: 'three', status: 'available' },
      gone: { code: 'four', status: 'deleted' },
    });
    await logic(
      {
        inserts: [{ code: 'three' }, { code: 'four' }, { code: 'five', status: 'draft' }, { code: 'five' }],
        updates: [{ id: 'a', patch: { code: 'two' } }, { id: 'b', patch: { code: 'one' } }],
        deletes: ['c'],
      } as never,
      ctx
    );
    expect(txCalls).toHaveLength(7);
  });

  it('writes an updated row only as it was read; a row changed meanwhile is unavailable', async () => {
    stored({ a: { code: 'one', status: 'available' } });
    const changes = {
      updates: [{ id: 'a', patch: { note: '1' } }, { id: 'a', patch: { note: '2' } }],
    } as never;
    await logic(changes, ctx);
    expect(txCalls.map((call) => ('precondition' in call ? call.precondition : null))).toEqual([{ lastUpdateTime: 'read-a' }, null]);
    simulateRollback = Object.assign(new Error('the stored version does not match'), { code: 9 });
    await expect(logic(changes, ctx)).rejects.toMatchObject({ code: 'unavailable' });
  });
});
