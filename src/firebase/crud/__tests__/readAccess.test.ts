/**
 * @fileoverview Firebase CRUD read functions run the shared read rule (core/schemas
 * crud/read): hidden statuses below admin, the `access.read` role, owners reading their
 * rows. The admin SDK bypasses the database rules, so `get`, `list` and `aggregate` are the
 * only enforcement. The logic factories are called directly with a fake Firestore whose
 * query applies `where` and `limit`, so a clause that is missing shows in the result.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('firebase-functions/v2', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn() },
}));

type Doc = Record<string, unknown>;

/** In-memory Firestore: one collection of documents by id. */
let docs: Map<string, Doc>;
/** The `where` clauses of the last query, to assert what reached Firestore. */
let lastWhere: Array<[string, string, unknown]>;

/** Query stub: `where` filters (==, not-in, and >= / <= between values of one type, as Firestore compares), `limit` caps; ordering and cursors are not needed here. */
function queryOf(
  where: Array<[string, string, unknown]> = [],
  cap = Infinity
): Record<string, unknown> {
  return {
    where: (field: string, op: string, value: unknown) =>
      queryOf([...where, [field, op, value]], cap),
    orderBy: () => queryOf(where, cap),
    limit: (n: number) => queryOf(where, n),
    get: async () => {
      lastWhere = where;
      const rows = [...docs.entries()].filter(([, data]) =>
        where.every(([field, op, value]) => {
          if (op === '==') return data[field] === value;
          if (op === 'not-in') return field in data && !(value as unknown[]).includes(data[field]);
          if (op === '>=') return typeof data[field] === typeof value && (data[field] as string) >= (value as string);
          if (op === '<=') return typeof data[field] === typeof value && (data[field] as string) <= (value as string);
          throw new Error(`fake Firestore: operator ${op} not supported`);
        })
      );
      const page = rows.slice(0, cap).map(([id, data]) => ({ id, data: () => data }));
      return { docs: page };
    },
  };
}

const mockDb = {
  collection: () => ({
    ...queryOf(),
    doc: (id: string) => ({
      id,
      get: async () => ({ exists: docs.has(id), id, data: () => docs.get(id) }),
    }),
  }),
};

vi.mock('@donotdev/firebase/server', () => ({
  getFirebaseAdminFirestore: () => mockDb,
}));

import { createSchemas, defineEntity } from '@donotdev/core/server';

import { aggregateEntitiesLogicFactory } from '../aggregate';
import { getEntityLogicFactory } from '../get';
import { listEntitiesLogicFactory } from '../list';

/** Read by admins only; the creator (createdById) reads their own rows whatever the status. */
const reportEntity = defineEntity({
  name: 'ReadReport',
  collection: 'read_reports',
  access: { read: 'admin' },
  ownership: { ownerFields: ['createdById'] },
  fields: {
    body: { name: 'body', label: 'body', type: 'text', visibility: 'user' },
    amount: { name: 'amount', label: 'amount', type: 'number', visibility: 'user' },
    createdById: { name: 'createdById', label: 'createdById', type: 'text', visibility: 'user' },
    status: { name: 'status', label: 'status', type: 'select', visibility: 'user' },
  },
});
/** Read by users: the hidden statuses are the only read rule. */
const noteEntity = defineEntity({
  name: 'ReadNote',
  collection: 'read_notes',
  access: { read: 'user' },
  fields: {
    body: { name: 'body', label: 'body', type: 'text', visibility: 'user' },
    amount: { name: 'amount', label: 'amount', type: 'number', visibility: 'user' },
    status: { name: 'status', label: 'status', type: 'select', visibility: 'user' },
  },
});

/** Read by anyone: the hidden statuses are the only read rule. */
const openNoteEntity = defineEntity({
  name: 'ReadOpenNote',
  collection: 'read_open_notes',
  access: { read: 'guest' },
  fields: {
    body: { name: 'body', label: 'body', type: 'text', visibility: 'guest' },
    status: { name: 'status', label: 'status', type: 'select', visibility: 'guest' },
  },
});

/** Read by users, owned rows, an admin-only field and a hidden one. */
const ledgerEntity = defineEntity({
  name: 'ReadLedger',
  collection: 'read_ledgers',
  access: { read: 'user' },
  ownership: { ownerFields: ['createdById'] },
  fields: {
    body: { name: 'body', label: 'body', type: 'text', visibility: 'user' },
    amount: { name: 'amount', label: 'amount', type: 'number', visibility: 'user' },
    cost: { name: 'cost', label: 'cost', type: 'number', visibility: 'admin' },
    pin: { name: 'pin', label: 'pin', type: 'number', visibility: 'hidden' },
    createdById: { name: 'createdById', label: 'createdById', type: 'text', visibility: 'user' },
    status: { name: 'status', label: 'status', type: 'select', visibility: 'user' },
    secretNote: { name: 'secretNote', label: 'secretNote', type: 'text', visibility: 'owner' },
    colors: { name: 'colors', label: 'colors', type: 'multiselect', visibility: 'user' },
    photos: { name: 'photos', label: 'photos', type: 'images', visibility: 'user' },
    paidOn: { name: 'paidOn', label: 'paidOn', type: 'date', visibility: 'user' },
  },
});

const ctxOf = (userRole: string, uid: string) =>
  ({
    uid,
    userRole,
    caller: { uid: userRole === 'guest' ? null : uid, role: userRole, tier: 'free', memberships: [] },
    request: { rawRequest: { get: () => undefined } },
  }) as never;
const user = ctxOf('user', 'user-1');
const owner = ctxOf('user', 'owner-1');
const admin = ctxOf('admin', 'admin-1');
const guest = ctxOf('guest', 'guest');

const noteSchema = createSchemas(noteEntity).get as never;
const reportSchema = createSchemas(reportEntity).get as never;

beforeEach(() => {
  docs = new Map<string, Doc>([
    ['a1', { body: 'a', amount: 10, status: 'available', createdById: 'owner-1' }],
    ['a2', { body: 'b', amount: 20, status: 'available', createdById: 'other-1' }],
    ['d1', { body: 'c', amount: 100, status: 'draft', createdById: 'owner-1' }],
    ['x1', { body: 'd', amount: 1000, status: 'deleted', createdById: 'other-1' }],
  ]);
  lastWhere = [];
});

describe('get', () => {
  const getNote = getEntityLogicFactory(noteEntity.collection, noteSchema, noteEntity);
  const getReport = getEntityLogicFactory(reportEntity.collection, reportSchema, reportEntity);

  it('throws at creation when no entity is registered for the collection', () => {
    expect(() => getEntityLogicFactory('no_such_collection', noteSchema)).toThrow(
      /No entity registered for collection 'no_such_collection'/
    );
  });

  it('a user reads a visible row, a hidden status is not-found', async () => {
    await expect(getNote({ id: 'a1' }, user)).resolves.toMatchObject({ id: 'a1', body: 'a' });
    await expect(getNote({ id: 'd1' }, user)).rejects.toMatchObject({ code: 'not-found' });
    await expect(getNote({ id: 'x1' }, user)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('an admin reads a hidden status', async () => {
    await expect(getNote({ id: 'd1' }, admin)).resolves.toMatchObject({ id: 'd1' });
  });

  it('below the read role is refused (permission-denied), an admin passes', async () => {
    await expect(getReport({ id: 'a2' }, user)).rejects.toMatchObject({
      code: 'permission-denied',
      details: { collection: reportEntity.collection, reason: 'audience' },
    });
    await expect(getReport({ id: 'a2' }, guest)).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(getReport({ id: 'a2' }, admin)).resolves.toMatchObject({ id: 'a2' });
  });

  it('the owner reads their row below the read role, even in a hidden status; not another one', async () => {
    await expect(getReport({ id: 'a1' }, owner)).resolves.toMatchObject({ id: 'a1' });
    await expect(getReport({ id: 'd1' }, owner)).resolves.toMatchObject({ id: 'd1' });
    await expect(getReport({ id: 'a2' }, owner)).rejects.toMatchObject({ code: 'permission-denied' });
  });

  it('a missing row is not-found', async () => {
    await expect(getNote({ id: 'nope' }, user)).rejects.toMatchObject({ code: 'not-found' });
  });
});

describe('list', () => {
  const list = listEntitiesLogicFactory(
    noteEntity.collection,
    noteSchema,
    undefined,
    undefined,
    false,
    noteEntity
  );

  it('throws at creation when no entity is registered for the collection', () => {
    expect(() => listEntitiesLogicFactory('no_such_collection', noteSchema)).toThrow(
      /No entity registered for collection 'no_such_collection'/
    );
  });

  it('below admin the query excludes hidden statuses (the page is exact, not post-filtered)', async () => {
    const result = await list({ limit: 2 }, user);
    expect(lastWhere).toContainEqual(['status', 'not-in', ['draft', 'deleted']]);
    expect(result.items.map((row: { id: string }) => row.id)).toEqual(['a1', 'a2']);
    expect(result.count).toBe(2);
    expect(result.hasMore).toBe(true);
  });

  it('a guest gets the same filter on an entity guests read; below the read audience, permission-denied', async () => {
    const listOpen = listEntitiesLogicFactory(
      openNoteEntity.collection,
      createSchemas(openNoteEntity).get as never,
      undefined,
      undefined,
      false,
      openNoteEntity
    );
    await listOpen({}, guest);
    expect(lastWhere).toContainEqual(['status', 'not-in', ['draft', 'deleted']]);
    await expect(list({}, guest)).rejects.toMatchObject({
      code: 'permission-denied',
      details: { collection: noteEntity.collection, reason: 'audience' },
    });
  });

  it('an admin lists every row, no read clause', async () => {
    const result = await list({}, admin);
    expect(lastWhere).toEqual([]);
    expect(result.items).toHaveLength(4);
  });
});

describe('list: fields the caller does not see', () => {
  const listLedger = listEntitiesLogicFactory(
    ledgerEntity.collection,
    createSchemas(ledgerEntity).get as never,
    undefined,
    ledgerEntity.ownership,
    false,
    ledgerEntity
  );

  it('refuses a where, orderBy or search on a field above the caller, a hidden or an unknown one', async () => {
    const refused = { code: 'permission-denied' };
    await expect(listLedger({ where: [['cost', '>', 5]] } as never, owner)).rejects.toMatchObject({
      ...refused,
      details: { collection: ledgerEntity.collection, field: 'cost' },
    });
    await expect(listLedger({ where: [['pin.value', '==', 1]] } as never, owner)).rejects.toMatchObject(refused);
    await expect(listLedger({ orderBy: [['cost', 'asc']] } as never, owner)).rejects.toMatchObject(refused);
    await expect(listLedger({ search: { field: 'nope', query: 'a' } } as never, owner)).rejects.toMatchObject(refused);
  });

  it('allows the base fields, and an owner field in the own list', async () => {
    docs.set('a1', { ...docs.get('a1'), secretNote: 'mine' });
    await expect(listLedger({ orderBy: [['createdAt', 'desc']] } as never, owner)).resolves.toMatchObject({ count: 1 });
    await expect(listLedger({ where: [['secretNote', '==', 'mine']] } as never, owner)).resolves.toMatchObject({ count: 1 });
  });

  it('sends the first picture of an images field, a multiselect whole', async () => {
    docs.set('a1', { ...docs.get('a1'), colors: ['red', 'blue'], photos: ['one.jpg', 'two.jpg'] });
    const { items } = await listLedger({}, owner);
    expect(items[0]).toMatchObject({ colors: ['red', 'blue'], photos: 'one.jpg' });
  });
});

describe('aggregate', () => {
  const aggregate = aggregateEntitiesLogicFactory(
    noteEntity.collection,
    noteSchema,
    {
      metrics: [
        { field: '*', operation: 'count', as: 'total' },
        { field: 'amount', operation: 'sum', as: 'sum' },
      ],
    },
    noteEntity
  );

  it('throws at creation when no entity is registered for the collection', () => {
    expect(() => aggregateEntitiesLogicFactory('no_such_collection', noteSchema, {})).toThrow(
      /No entity registered for collection 'no_such_collection'/
    );
  });

  it('below admin the hidden-status rows are in no total', async () => {
    const result = await aggregate({}, user);
    expect(result.metrics).toEqual({ total: 2, sum: 30 });
    expect(result.meta.totalDocs).toBe(2);
    expect(lastWhere).toContainEqual(['status', 'not-in', ['draft', 'deleted']]);
  });

  it('keeps the request filters next to the read filter', async () => {
    const result = await aggregate({ where: [['body', '==', 'a']] }, user);
    expect(result.metrics).toEqual({ total: 1, sum: 10 });
    expect(lastWhere).toContainEqual(['status', 'not-in', ['draft', 'deleted']]);
    expect(lastWhere).toContainEqual(['body', '==', 'a']);
  });

  it('an admin aggregates every row', async () => {
    const result = await aggregate({}, admin);
    expect(result.metrics).toEqual({ total: 4, sum: 1130 });
  });
});

describe('aggregate: fields and ownership of the caller', () => {
  const ledgerSchema = createSchemas(ledgerEntity).get as never;
  const total = aggregateEntitiesLogicFactory(
    ledgerEntity.collection,
    ledgerSchema,
    { metrics: [{ field: 'amount', operation: 'sum', as: 'sum' }] },
    ledgerEntity
  );

  it('refuses a request where or dateRange on a field the role does not see', async () => {
    await expect(total({ where: [['cost', '>', 5]] }, owner)).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(total({ where: [['pin', '==', 1]] }, owner)).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(total({ where: [['nope', '==', 1]] }, owner)).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(total({ dateRange: { field: 'cost', start: '2020-01-01' } }, owner)).rejects.toMatchObject({
      code: 'permission-denied',
      details: { collection: ledgerEntity.collection, field: 'cost' },
    });
  });

  it('an admin filters on an admin field; a hidden one stays refused', async () => {
    docs.set('a1', { ...docs.get('a1'), cost: 7 });
    await expect(total({ where: [['cost', '==', 7]] }, admin)).resolves.toMatchObject({ metrics: { sum: 10 } });
    await expect(total({ where: [['pin', '==', 1]] }, admin)).rejects.toMatchObject({ code: 'permission-denied' });
  });

  it('below admin counts only the caller own rows; an admin counts every readable row', async () => {
    expect((await total({}, owner)).metrics).toEqual({ sum: 10 });
    expect(lastWhere).toContainEqual(['createdById', '==', 'owner-1']);
    expect((await total({}, admin)).metrics).toEqual({ sum: 1130 });
    expect(lastWhere).not.toContainEqual(['createdById', '==', 'admin-1']);
  });

  it('a dateRange matches dates as they are stored (text), both ends included', async () => {
    docs.set('a1', { ...docs.get('a1'), paidOn: '2026-01-10' });
    docs.set('d1', { ...docs.get('d1'), paidOn: '2026-01-31T09:00:00.000Z' });
    docs.set('a2', { ...docs.get('a2'), paidOn: '2026-02-10' });
    const january = { field: 'paidOn', start: '2026-01-10T00:00:00.000Z', end: '2026-01-31' };
    expect((await total({ dateRange: january }, admin)).metrics).toEqual({ sum: 110 });
    await expect(total({ dateRange: { field: 'paidOn', start: 'soon' } }, admin)).rejects.toMatchObject({ code: 'invalid-argument' });
  });

  it('an average leaves the rows without a value out', async () => {
    docs = new Map<string, Doc>([
      ['a1', { amount: 10, status: 'available' }],
      ['a2', { amount: 20, status: 'available' }],
      ['a3', { amount: null, status: 'available' }],
    ]);
    const average = aggregateEntitiesLogicFactory(
      ledgerEntity.collection,
      ledgerSchema,
      { metrics: [{ field: 'amount', operation: 'avg', as: 'avg' }] },
      ledgerEntity
    );
    const result = await average({}, admin);
    expect(result.metrics).toEqual({ avg: 15 });
    expect(result.meta).toMatchObject({ totalDocs: 3, truncated: false });
  });

  it('a minimum or maximum of dates is the date as stored, null without any', async () => {
    docs = new Map<string, Doc>([
      ['a1', { amount: 9, paidOn: '2026-02-10', status: 'available' }],
      ['a2', { amount: 10, paidOn: '2026-01-31', status: 'available' }],
      ['a3', { amount: null, paidOn: null, status: 'available' }],
    ]);
    const bounds = aggregateEntitiesLogicFactory(
      ledgerEntity.collection,
      ledgerSchema,
      {
        metrics: [
          { field: 'paidOn', operation: 'min', as: 'first' },
          { field: 'paidOn', operation: 'max', as: 'last' },
          { field: 'amount', operation: 'max', as: 'highest' },
        ],
      },
      ledgerEntity
    );
    expect((await bounds({}, admin)).metrics).toEqual({ first: '2026-01-31', last: '2026-02-10', highest: 10 });
    docs = new Map<string, Doc>();
    expect((await bounds({}, admin)).metrics).toEqual({ first: null, last: null, highest: null });
  });

  it('an entity without owners is unscoped', async () => {
    const notes = aggregateEntitiesLogicFactory(
      noteEntity.collection,
      noteSchema,
      { metrics: [{ field: 'amount', operation: 'sum', as: 'sum' }] },
      noteEntity
    );
    expect((await notes({}, user)).metrics).toEqual({ sum: 30 });
  });
});
