/**
 * @fileoverview Supabase CRUD functions run the shared write check (core/schemas crud/access):
 * role per operation, row owner below admin, each written field's `editable` rule. The
 * service role bypasses the database rules, so these functions are the only enforcement.
 * The base handler wrapper is stubbed (inner logic called directly).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../baseFunction.js', () => ({
  createSupabaseHandler: vi.fn(
    (_operationName: string, _schema: unknown, handler: unknown) => handler
  ),
}));

vi.mock('@donotdev/supabase/server', () => ({
  defaultFieldMapper: {
    toBackendField: (f: string) => f,
    toBackendKeys: (o: Record<string, unknown>) => o,
    fromBackendRow: (r: Record<string, unknown>) => r,
  },
}));

import { createSchemas } from '@donotdev/core/server';
import { contractNoteEntity } from '@dndev/test-entities';

import { createSupabaseBulkEntity } from '../crud/bulk.js';
import { createSupabaseCreateEntity } from '../crud/create.js';
import { createSupabaseDeleteEntity } from '../crud/delete.js';
import { createSupabaseUpdateEntity } from '../crud/update.js';

const schemas = createSchemas(contractNoteEntity);
const COLLECTION = contractNoteEntity.collection;

type Row = Record<string, unknown>;
type Handler = (data: unknown, ctx: unknown) => Promise<unknown>;

/** In-memory service-role client: select / insert / update / delete by id, and the bulk RPC. */
let rows: Row[] = [];
const inserted: Row[] = [];
const updated: Row[] = [];
const deleted: string[] = [];
const rpc = vi.fn(async (_name: string, args: { p_inserts: Row[]; p_updates: { id: string }[]; p_deletes: string[] }) => ({
  data: {
    insertedIds: args.p_inserts.map((_, i) => `n${i}`),
    updatedIds: args.p_updates.map((u) => u.id),
    deletedIds: args.p_deletes,
  },
  error: null,
}));
const supabaseAdmin = {
  rpc,
  from: () => {
    const query: { op: string; ids: string[] | null; payload: Row | null } = {
      op: 'select',
      ids: null,
      payload: null,
    };
    const matching = () => rows.filter((r) => !query.ids || query.ids.includes(String(r.id)));
    const self: Record<string, unknown> = {
      select: () => self,
      insert: (payload: Row) => {
        query.op = 'insert';
        query.payload = payload;
        inserted.push(payload);
        return self;
      },
      update: (payload: Row) => {
        query.op = 'update';
        query.payload = payload;
        updated.push(payload);
        return self;
      },
      delete: () => {
        query.op = 'delete';
        return self;
      },
      eq: (_column: string, id: string) => {
        query.ids = [id];
        return self;
      },
      in: (_column: string, ids: string[]) => {
        query.ids = ids;
        return self;
      },
      single: async () => {
        if (query.op === 'insert') return { data: { id: 'n1', ...query.payload }, error: null };
        const row = matching()[0];
        if (!row) return { data: null, error: { message: 'not found' } };
        return { data: query.op === 'update' ? { ...row, ...query.payload } : row, error: null };
      },
      then: (resolve: (value: unknown) => unknown) => {
        if (query.op === 'delete') {
          deleted.push(...(query.ids ?? []));
          return Promise.resolve({ error: null }).then(resolve);
        }
        return Promise.resolve({ data: matching(), error: null }).then(resolve);
      },
    };
    return self;
  },
};

const ctxOf = (userRole: string, uid: string) => ({ uid, userRole, headers: new Headers(), supabaseAdmin });
const owner = ctxOf('user', 'owner-1');
const stranger = ctxOf('user', 'other-1');
const admin = ctxOf('admin', 'admin-1');
const guest = ctxOf('guest', 'guest');

const create = createSupabaseCreateEntity(
  COLLECTION, schemas.create as never, schemas.draft as never, 'guest'
) as unknown as Handler;
const update = createSupabaseUpdateEntity(
  COLLECTION, schemas.update as never, schemas.draft as never, 'user'
) as unknown as Handler;
const remove = createSupabaseDeleteEntity(COLLECTION, 'user') as unknown as Handler;
const bulk = createSupabaseBulkEntity(
  COLLECTION,
  schemas.create as never,
  schemas.draft as never,
  schemas.update as never,
  { create: 'guest', read: 'user', update: 'user', delete: 'user' }
) as unknown as Handler;

beforeEach(() => {
  rows = [
    { id: 'r1', createdById: 'owner-1', body: 'a', status: 'available' },
    { id: 'r2', createdById: 'other-1', body: 'b', status: 'available' },
  ];
  inserted.length = 0;
  updated.length = 0;
  deleted.length = 0;
  rpc.mockClear();
});

describe('factory entity resolution', () => {
  it('throws at creation when no entity is registered for the collection', () => {
    expect(() =>
      createSupabaseDeleteEntity('no_such_collection', 'user')
    ).toThrow(/No entity registered for collection 'no_such_collection'/);
  });
});

describe('create', () => {
  it('a guest creates with an open field and a create-only field', async () => {
    await expect(create({ payload: { body: 'x', createOnly: 'once' } }, guest)).resolves.toBeDefined();
    expect(inserted).toHaveLength(1);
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
    expect(inserted).toHaveLength(1);
  });

  it('an admin writes admin fields, not super fields', async () => {
    await expect(create({ payload: { adminNote: 'x' } }, admin)).resolves.toBeDefined();
    await expect(create({ payload: { superNote: 'x' } }, admin)).rejects.toMatchObject({
      details: { field: 'superNote', rule: 'super' },
    });
  });
});

describe('update', () => {
  it('the owner updates, a non-owner is refused (reason owner)', async () => {
    await expect(update({ id: 'r1', payload: { body: 'new' } }, owner)).resolves.toBeDefined();
    await expect(update({ id: 'r1', payload: { body: 'new' } }, stranger)).rejects.toMatchObject({
      code: 'permission-denied',
      details: { collection: COLLECTION, op: 'update', reason: 'owner' },
    });
    expect(updated).toHaveLength(1);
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

  it('an unchanged value passes', async () => {
    rows[0] = { ...rows[0], adminNote: 'kept' };
    await expect(update({ id: 'r1', payload: { adminNote: 'kept', body: 'n' } }, owner)).resolves.toBeDefined();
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
  it('the owner deletes, a non-owner is refused, a missing row is not-found', async () => {
    await expect(remove({ id: 'r1' }, owner)).resolves.toEqual({ success: true });
    await expect(remove({ id: 'r2' }, owner)).rejects.toMatchObject({
      code: 'permission-denied',
      details: { op: 'delete', reason: 'owner' },
    });
    await expect(remove({ id: 'zz' }, owner)).rejects.toMatchObject({ code: 'not-found' });
    expect(deleted).toEqual(['r1']);
  });

  it('an admin deletes any row', async () => {
    await expect(remove({ id: 'r2' }, admin)).resolves.toEqual({ success: true });
    expect(deleted).toEqual(['r2']);
  });
});

describe('bulk', () => {
  it('a refused row rejects the whole atomic request, nothing written', async () => {
    await expect(
      bulk(
        { inserts: [{ body: 'ok' }], updates: [{ id: 'r1', patch: { adminNote: 'x' } }] },
        owner
      )
    ).rejects.toMatchObject({
      code: 'permission-denied',
      details: { op: 'update', reason: 'field', field: 'adminNote' },
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('refuses a non-owner update and a non-owner delete', async () => {
    await expect(bulk({ updates: [{ id: 'r2', patch: { body: 'x' } }] }, owner)).rejects.toMatchObject({
      details: { op: 'update', reason: 'owner' },
    });
    await expect(bulk({ deletes: ['r2'] }, owner)).rejects.toMatchObject({
      details: { op: 'delete', reason: 'owner' },
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('allowed rows write in one RPC', async () => {
    await expect(
      bulk(
        {
          inserts: [{ body: 'ok', createOnly: 'once' }],
          updates: [{ id: 'r1', patch: { userNote: 'u' } }],
        },
        owner
      )
    ).resolves.toMatchObject({ updatedIds: ['r1'] });
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});
