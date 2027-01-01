/**
 * @fileoverview Unit tests of the Supabase CRUD service as its caller: the write pipeline
 * (`createRow`, `updateRow`, `deleteRow`: MFA, the entity's CRUD rules, unique keys, PII, audit
 * fields, the write with the caller's client, audit log; database refusals mapped), the read
 * (`readRow`: the caller's columns, no code filter), the aggregate in the database
 * (`aggregateEntities`: the data API's aggregate select, never rows), and the AI entity port
 * acting as the call's caller (the request's own, or the named user read now).
 */

import { piiSecretEntity, weightedProductEntity } from '@dndev/test-entities';
import { describe, expect, it, vi } from 'vitest';

import { defineEntity } from '@donotdev/core/server';
import type { Caller, SecurityContext } from '@donotdev/core/server';

const callerById = vi.hoisted(() => vi.fn());
vi.mock('../auth/databaseRole.js', () => ({ callerById }));
const asCaller = vi.hoisted(() => vi.fn());
vi.mock('../caller.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../caller.js')>()),
  asCaller,
}));

import { supabaseEntityPort } from '../ai/entityPort.js';
import type { SupabaseHandlerContext } from '../baseFunction.js';
import { aggregateEntities } from '../crud/aggregate.js';
import { crudTargetOf, databaseError } from '../crud/rows.js';
import { createRow, deleteRow, readRow, updateRow } from '../crud/write.js';
import type { WriteActor } from '../crud/write.js';

type Call = [string, ...unknown[]];
interface Result {
  data?: unknown;
  error?: { code?: string; message: string } | null;
  count?: number;
}

/** A Supabase client recording its calls; each awaited query or RPC takes the next result. */
function fakeDb(results: Result[] = []) {
  const calls: Call[] = [];
  const next = (): Result => results.shift() ?? { data: null, error: null };
  const builder = (): Record<string, unknown> => {
    const b: Record<string, unknown> = {};
    for (const m of ['select', 'insert', 'update', 'delete', 'eq', 'neq', 'in', 'gt', 'or', 'ilike', 'not', 'limit', 'order', 'range', 'maybeSingle']) {
      b[m] = (...args: unknown[]) => {
        calls.push([m, ...args]);
        return b;
      };
    }
    b.then = (resolve: (r: Result) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(next()).then(resolve, reject);
    return b;
  };
  const db = {
    from: (table: string) => {
      calls.push(['from', table]);
      return builder();
    },
    rpc: (fn: string, args: unknown) => {
      calls.push(['rpc', fn, args]);
      return Promise.resolve(next());
    },
  };
  return { calls, db: db as never };
}

const user: Caller = { uid: 'u1', role: 'user', tier: 'free', memberships: [] };
const actor = (db: never, caller: Caller = user): WriteActor => ({ caller, db });
const products = crudTargetOf(weightedProductEntity);
const ROW = { id: 'p1', status: 'available', name: 'A', weight_grams: 50, brand_id: 'b1' };

describe('createRow', () => {
  it('validates, writes the parse output with a minted id, never the author (the database stamps it), as the caller', async () => {
    const { calls, db } = fakeDb([{ error: null }, { data: ROW, error: null }]);
    const row = await createRow(products, actor(db), { name: 'A', weightGrams: 50, brandId: 'b1' });
    const insert = calls.find(([m]) => m === 'insert')?.[1] as Record<string, unknown>;
    expect(insert).toMatchObject({ name: 'A', weight_grams: 50, brand_id: 'b1' });
    expect(insert.created_by_id).toBeUndefined();
    expect(insert.updated_by_id).toBeUndefined();
    expect(typeof insert.id).toBe('string');
    expect(row).toMatchObject({ id: 'p1', name: 'A', weightGrams: 50 });
  });

  it('refuses invalid values before any write (the entity schema)', async () => {
    const { calls, db } = fakeDb();
    await expect(createRow(products, actor(db), { weightGrams: 50 })).rejects.toMatchObject({ code: 'invalid-argument' });
    expect(calls.some(([m]) => m === 'insert')).toBe(false);
  });

  it("a database refusal (policy, grant, missing write claim) is permission-denied", async () => {
    const { db } = fakeDb([{ error: { code: '42501', message: 'new row violates row-level security policy' } }]);
    await expect(createRow(products, actor(db), { name: 'A' })).rejects.toMatchObject({
      code: 'permission-denied',
      details: { reason: 'database' },
    });
  });

  it('a guest or a visitor writes no author', async () => {
    const { calls, db } = fakeDb([{ error: null }, { data: null, error: null }]);
    const visitor: Caller = { uid: null, role: 'guest', tier: 'free', memberships: [], visitor: { tenantId: 't1', visitorId: 'v1' } };
    const row = await createRow(products, actor(db, visitor), { name: 'A' });
    const insert = calls.find(([m]) => m === 'insert')?.[1] as Record<string, unknown>;
    expect(insert.created_by_id).toBeUndefined();
    expect(row).toMatchObject({ name: 'A' });
  });

  it('encrypts PII fields before the write and decrypts them on the read back', async () => {
    const security = {
      encryptPii: vi.fn((row: Record<string, unknown>) => ({ ...row, secret: `enc(${String(row.secret)})` })),
      decryptPii: vi.fn((row: Record<string, unknown>) => ({ ...row, secret: 'plain' })),
      audit: vi.fn(),
    } as unknown as SecurityContext;
    const target = crudTargetOf(piiSecretEntity, security);
    const { calls, db } = fakeDb([{ error: null }, { data: { id: 's1', status: 'available', secret: 'enc(x)' }, error: null }]);
    const row = await createRow(target, actor(db), { secret: 'x' });
    expect(calls.find(([m]) => m === 'insert')?.[1]).toMatchObject({ secret: 'enc(x)' });
    expect(row.secret).toBe('plain');
    expect(security.audit).toHaveBeenCalledWith(expect.objectContaining({ type: 'crud.create', collection: 'pii_secrets', userId: 'u1' }));
  });

  it('an entity with PII fields needs the security context', () => {
    expect(() => crudTargetOf(piiSecretEntity)).toThrow(/piiFields/);
  });
});

describe('MFA (security.requireMfa)', () => {
  const mfaEntity = defineEntity({
    name: 'Ledger',
    collection: 'ledgers',
    security: { requireMfa: 'admin' },
    fields: { title: { name: 'title', label: 'Title', type: 'text', visibility: 'guest' } },
  });
  const target = crudTargetOf(mfaEntity);
  const admin = (aal?: 'aal1' | 'aal2'): Caller => ({ uid: 'a1', role: 'admin', tier: 'free', memberships: [], ...(aal ? { aal } : {}) });

  it('an admin without aal2 is refused, nothing written', async () => {
    const { calls, db } = fakeDb();
    await expect(createRow(target, actor(db, admin('aal1')), { title: 'x' })).rejects.toMatchObject({
      code: 'permission-denied',
      details: { reason: 'mfa' },
    });
    await expect(deleteRow(target, actor(db, admin()), 'l1')).rejects.toMatchObject({ details: { reason: 'mfa' } });
    expect(calls).toEqual([]);
  });

  it('an admin with aal2, or a role below the rule, writes', async () => {
    const { db } = fakeDb([{ error: null }, { data: { id: 'l1', status: 'available', title: 'x' }, error: null }]);
    await expect(createRow(target, actor(db, admin('aal2')), { title: 'x' })).resolves.toMatchObject({ id: 'l1' });
    const below = fakeDb([{ error: null }, { data: null, error: null }]);
    await expect(createRow(target, actor(below.db), { title: 'x' })).resolves.toMatchObject({ title: 'x' });
  });
});

describe('CRUD rule 9: required fields the caller does not supply (database decides the stored row)', () => {
  const ticketEntity = defineEntity({
    name: 'RuleNineTicket',
    collection: 'rule_nine_tickets',
    access: { create: 'user', read: 'user', update: 'user', delete: 'admin' },
    ownership: { ownerFields: ['createdById'] },
    fields: {
      subject: { name: 'subject', label: 'Subject', type: 'text', visibility: 'user', validation: { required: true } },
      priority: { name: 'priority', label: 'Priority', type: 'text', visibility: 'user', validation: { required: true }, editable: 'admin' },
      reference: { name: 'reference', label: 'Reference', type: 'text', visibility: 'user', validation: { required: true }, editable: false },
    },
  });
  const tickets = crudTargetOf(ticketEntity);
  const admin: Caller = { uid: 'a1', role: 'admin', tier: 'free', memberships: [] };
  const STORED = { id: 't1', status: 'available', subject: 'a', priority: 'high', reference: 'r1' };
  const wrote = (calls: Call[], method: 'insert' | 'update') => calls.some(([m]) => m === method);
  const createdDb = () => fakeDb([{ error: null }, { data: { ...STORED }, error: null }]);
  const updatedDb = () => fakeDb([{ data: STORED, error: null }, { data: [{ id: 't1' }], error: null }, { data: STORED, error: null }]);

  it('create: a user omitting the admin-only and the locked required fields is accepted at validation (the write reaches the database)', async () => {
    const { calls, db } = createdDb();
    await createRow(tickets, actor(db), { subject: 'a' });
    expect(wrote(calls, 'insert')).toBe(true);
  });

  it('create: an admin omitting the admin-only required field is refused at validation, nothing written', async () => {
    const { calls, db } = createdDb();
    await expect(createRow(tickets, actor(db, admin), { subject: 'a' })).rejects.toMatchObject({ code: 'invalid-argument' });
    expect(wrote(calls, 'insert')).toBe(false);
  });

  it('create: an admin omitting only the locked required field (editable: false) is accepted: demanded from nobody', async () => {
    const { calls, db } = createdDb();
    await createRow(tickets, actor(db, admin), { subject: 'a', priority: 'high' });
    expect(wrote(calls, 'insert')).toBe(true);
  });

  it('create: a user sending the admin-only field is not refused by write.ts (rule 5 is the database policy / guard here)', async () => {
    const { calls, db } = createdDb();
    await createRow(tickets, actor(db), { subject: 'a', priority: 'high' });
    expect(calls.find(([m]) => m === 'insert')?.[1]).toMatchObject({ priority: 'high' });
  });

  it('update: a user clearing the admin-only field is accepted at validation (not demanded from them); an admin is refused', async () => {
    const user = updatedDb();
    await updateRow(tickets, actor(user.db), 't1', { priority: null });
    expect(wrote(user.calls, 'update')).toBe(true);
    const adminDb = updatedDb();
    await expect(updateRow(tickets, actor(adminDb.db, admin), 't1', { priority: null })).rejects.toMatchObject({ code: 'invalid-argument' });
    expect(wrote(adminDb.calls, 'update')).toBe(false);
  });

  it('update: an admin clearing the locked required field is accepted at validation (demanded from nobody)', async () => {
    const { calls, db } = updatedDb();
    await updateRow(tickets, actor(db, admin), 't1', { reference: null });
    expect(wrote(calls, 'update')).toBe(true);
  });
});

describe('updateRow / deleteRow / readRow', () => {
  it('a row hidden from the caller is not found', async () => {
    const { db } = fakeDb([{ data: null, error: null }]);
    await expect(updateRow(products, actor(db), 'p1', { name: 'B' })).rejects.toMatchObject({ code: 'not-found' });
  });

  it('an update the database matched to no row for the caller is permission-denied', async () => {
    const { db } = fakeDb([{ data: ROW, error: null }, { data: [], error: null }]);
    await expect(updateRow(products, actor(db), 'p1', { name: 'B' })).rejects.toMatchObject({ code: 'permission-denied' });
  });

  it('updates the parse output, never the author (the database stamps it), as the caller', async () => {
    const { calls, db } = fakeDb([{ data: ROW, error: null }, { data: [{ id: 'p1' }], error: null }, { data: { ...ROW, name: 'B' }, error: null }]);
    expect(await updateRow(products, actor(db), 'p1', { name: 'B' })).toMatchObject({ name: 'B' });
    expect(calls.find(([m]) => m === 'update')?.[1]).toEqual({ name: 'B' });
  });

  it('a plain entity is deleted; one with owners is soft-deleted (no delete event)', async () => {
    const plain = fakeDb([{ data: [{ id: 'p1' }], error: null }]);
    await deleteRow(products, actor(plain.db), 'p1');
    expect(plain.calls.map(([m]) => m)).toContain('delete');
    const owned = { ...products, entity: { ...products.entity, ownership: { ownerFields: ['brandId'] } } } as never;
    const soft = fakeDb([{ data: [{ id: 'p1' }], error: null }]);
    await deleteRow(owned, actor(soft.db), 'p1');
    expect(soft.calls.map(([m]) => m)).not.toContain('delete');
    expect(soft.calls.find(([m]) => m === 'update')?.[1]).toMatchObject({ status: 'deleted' });
  });

  it("reads the caller's columns only, no row filter in code", async () => {
    const { calls, db } = fakeDb([{ data: ROW, error: null }]);
    await readRow(products, actor(db), 'p1');
    const select = String(calls.find(([m]) => m === 'select')?.[1]).split(',');
    expect(select).toEqual(expect.arrayContaining(['id', 'status', 'name', 'weight_grams', 'brand_id']));
    expect(select).not.toContain('paid_at');
    expect(calls.filter(([m]) => m === 'eq')).toEqual([['eq', 'id', 'p1']]);
    expect(calls.some(([m]) => m === 'not' || m === 'neq')).toBe(false);
  });
});

describe('aggregateEntities', () => {
  it('a grouped total runs in the database (aggregate select), keyed by the group values', async () => {
    const { calls, db } = fakeDb([{ data: [{ brand_id: 'b1', value: 120 }, { brand_id: 'b2', value: 30 }], error: null }]);
    const result = await aggregateEntities(products, actor(db), {
      aggregate: { field: 'weightGrams', operation: 'sum' },
      groupBy: ['brandId'],
      where: [['name', '==', 'A']],
    });
    expect(calls).toContainEqual(['select', 'brand_id,value:weight_grams.sum()']);
    expect(calls).toContainEqual(['eq', 'name', 'A']);
    expect(result).toEqual({ value: { b1: 120, b2: 30 } });
  });

  it('an ungrouped count or total is one row computed by the database', async () => {
    const counted = fakeDb([{ data: [{ value: 7 }], error: null }]);
    expect(await aggregateEntities(products, actor(counted.db), { aggregate: { field: 'id', operation: 'count' } })).toEqual({ value: 7 });
    expect(counted.calls).toContainEqual(['select', 'value:count()']);
    const avg = fakeDb([{ data: [{ value: 12.5 }], error: null }]);
    expect(await aggregateEntities(products, actor(avg.db), { aggregate: { field: 'weightGrams', operation: 'avg' } })).toEqual({ value: 12.5 });
  });

  it('a minimum or maximum is the value as stored, a date or a text included, null without rows', async () => {
    const answer = async (value: unknown) => {
      const { db } = fakeDb([{ data: [{ value }], error: null }]);
      return aggregateEntities(products, actor(db), { aggregate: { field: 'name', operation: 'max' } });
    };
    expect(await answer('2026-12-28')).toEqual({ value: '2026-12-28' });
    expect(await answer(12)).toEqual({ value: 12 });
    expect(await answer(null)).toEqual({ value: null });
  });

  it('a minimum of an encrypted field is refused before the query', async () => {
    const { calls, db } = fakeDb();
    await expect(
      aggregateEntities({ ...products, piiFields: ['name'] }, actor(db), { aggregate: { field: 'name', operation: 'min' } })
    ).rejects.toMatchObject({ code: 'invalid-argument' });
    expect(calls.filter(([m]) => m === 'select')).toEqual([]);
  });

  it('a field the entity lacks is refused before the query', async () => {
    const { calls, db } = fakeDb();
    await expect(aggregateEntities(products, actor(db), { aggregate: { field: 'price', operation: 'sum' } })).rejects.toMatchObject({
      code: 'invalid-argument',
    });
    expect(calls.filter(([m]) => m === 'select')).toEqual([]);
  });
});

describe('supabaseEntityPort', () => {
  const platform = (db: never): SupabaseHandlerContext =>
    ({ uid: 'u1', principal: user, supabaseCaller: () => db }) as unknown as SupabaseHandlerContext;

  it("the request's own caller reads with the request's client", async () => {
    const { calls, db } = fakeDb([{ data: ROW, error: null }]);
    const row = await supabaseEntityPort().get(weightedProductEntity, { id: 'p1' }, { caller: { sub: 'u1' }, platform: platform(db) } as never);
    expect(row).toMatchObject({ id: 'p1' });
    expect(calls[0]).toEqual(['from', 'weighted_products']);
    expect(callerById).not.toHaveBeenCalled();
  });

  it("another user (an approved task's requester) is read now and acted as", async () => {
    const requester = { caller: { ...user, uid: 'u2' }, appMetadata: {} };
    callerById.mockResolvedValueOnce(requester);
    const theirs = fakeDb([{ data: { ...ROW, name: 'theirs' }, error: null }]);
    asCaller.mockReturnValueOnce(theirs.db);
    const mine = fakeDb();
    const row = await supabaseEntityPort().get(weightedProductEntity, { id: 'p1' }, { caller: { sub: 'u2' }, platform: platform(mine.db) } as never);
    expect(callerById).toHaveBeenCalledWith('u2');
    expect(asCaller).toHaveBeenCalledWith(requester);
    expect(row).toMatchObject({ name: 'theirs' });
    expect(mine.calls).toEqual([]);
  });

  it('a row the caller may not read is not found', async () => {
    const { db } = fakeDb([{ data: null, error: null }]);
    await expect(
      supabaseEntityPort().get(weightedProductEntity, { id: 'p1' }, { caller: { sub: 'u1' }, platform: platform(db) } as never)
    ).rejects.toMatchObject({ code: 'not-found' });
  });
});

describe('databaseError: database refusals as framework errors', () => {
  const check = (constraint: string) => ({
    code: '23514',
    message: `new row for relation "weighted_products" violates check constraint "${constraint}"`,
  });

  it('a generated CHECK names the field, the rule and the i18n key', () => {
    expect(databaseError(check('weighted_products_weight_grams_range'), products, 'create')).toMatchObject({
      code: 'validation-failed',
      details: { field: 'weightGrams', rule: 'range', constraint: 'weighted_products_weight_grams_range', i18nKey: 'crud:childRows.invalidValue' },
    });
  });

  it('an app rule `<code>[:<detail>]` gives its code as the reason', () => {
    expect(databaseError({ code: '23514', message: 'publish_blocked:image' }, products, 'update')).toMatchObject({
      code: 'validation-failed',
      details: { reason: 'publish_blocked' },
    });
    expect(databaseError({ code: 'P0001', message: 'supply_order_closed' }, products, 'update').details).toMatchObject({
      reason: 'supply_order_closed',
    });
  });

  it('the editable guard names the field and the rule', () => {
    const guard = { code: 'DN403', message: 'weighted_products_weight_grams_not_editable: edit', details: '{"column":"weight_grams","rule":"[]"}' };
    expect(databaseError(guard, products, 'update')).toMatchObject({
      code: 'permission-denied',
      details: { reason: 'field', field: 'weightGrams', rule: '[]' },
    });
  });

  it('policies, keys, rate limit and the rest', () => {
    expect(databaseError({ code: '42501', message: 'rls' }, products, 'create').code).toBe('permission-denied');
    expect(databaseError({ code: '23505', message: 'dup' }, products, 'create').code).toBe('already-exists');
    expect(databaseError({ code: '23503', message: 'fk' }, products, 'delete')).toMatchObject({ code: 'invalid-argument', details: { reason: 'reference' } });
    expect(databaseError({ code: 'PT429', message: 'slow down' }, products, 'create').code).toBe('rate-limit-exceeded');
    expect(databaseError(check('hand_written'), products, 'create').code).toBe('invalid-argument');
    expect(databaseError({ code: 'XX000', message: 'boom' }, products, 'create').code).toBe('internal');
  });
});

describe('deleteRow: the files of a hard-deleted row', () => {
  const STORAGE = 'https://x.supabase.co/storage/v1/object/public';
  const gallery = crudTargetOf(
    defineEntity({
      name: 'DeleteGallery',
      collection: 'delete_galleries',
      fields: {
        title: { name: 'title', label: 'Title', type: 'text', visibility: 'guest' },
        pictures: { name: 'pictures', label: 'Pictures', type: 'images', visibility: 'guest' },
        proof: { name: 'proof', label: 'Proof', type: 'document', visibility: 'admin', options: { fieldSpecific: { private: true } } },
      },
    })
  );
  const admin: Caller = { ...user, uid: 'a1', role: 'admin' };
  const stored = {
    id: 'g1',
    status: 'available',
    title: 'G',
    pictures: [
      { fullUrl: `${STORAGE}/uploads/delete_galleries/full.webp`, thumbUrl: `${STORAGE}/uploads/delete_galleries/thumb.webp` },
      `${STORAGE}/uploads/other_collection/theirs.webp`,
    ],
    proof: { private: true, path: 'delete_galleries/proofs/p.pdf', filename: 'p.pdf', size: 1 },
  };
  /** fakeDb plus Storage: `remove` records its calls and answers `removeError` */
  function withStorage(results: Result[], removeError: { message: string } | null = null) {
    const fake = fakeDb(results);
    const removed: [string, string[]][] = [];
    (fake.db as unknown as Record<string, unknown>).storage = {
      from: (bucket: string) => ({
        remove: async (paths: string[]) => {
          removed.push([bucket, paths]);
          return { data: removeError ? null : paths.map((name) => ({ name })), error: removeError };
        },
      }),
    };
    return { ...fake, removed };
  }

  it('reads the row, deletes it, then removes its files of the collection as the caller', async () => {
    const { calls, db, removed } = withStorage([{ data: stored, error: null }, { data: [{ id: 'g1' }], error: null }]);
    await deleteRow(gallery, actor(db, admin), 'g1');
    const order = calls.map(([m]) => m);
    expect(order.indexOf('maybeSingle')).toBeLessThan(order.indexOf('delete'));
    expect(removed).toEqual(
      expect.arrayContaining([
        ['uploads', ['delete_galleries/full.webp', 'delete_galleries/thumb.webp']],
        ['private', ['delete_galleries/proofs/p.pdf']],
      ])
    );
    expect(removed).toHaveLength(2);
  });

  it('a file another row of the collection still holds is kept: one containment query per upload field, after the delete', async () => {
    const { calls, db, removed } = withStorage([
      { data: stored, error: null },
      { data: [{ id: 'g1' }], error: null },
      { data: [], error: null },
      { data: [{ proof: stored.proof }], error: null },
    ]);
    await deleteRow(gallery, actor(db, admin), 'g1');
    const order = calls.map(([m]) => m);
    const ors = calls.filter(([m]) => m === 'or').map(([, filter]) => String(filter));
    expect(ors).toHaveLength(2);
    expect(order.indexOf('or')).toBeGreaterThan(order.indexOf('delete'));
    expect(ors[0]).toContain('pictures.cs."[{\\"fullUrl\\":');
    expect(ors[1]).toContain('proof.cs."{\\"private\\":true');
    expect(removed).toEqual([['uploads', ['delete_galleries/full.webp', 'delete_galleries/thumb.webp']]]);
  });

  it('a failed reference query removes nothing; the delete still succeeds', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { db, removed } = withStorage([
      { data: stored, error: null },
      { data: [{ id: 'g1' }], error: null },
      { data: null, error: { code: 'XX000', message: 'boom' } },
    ]);
    await expect(deleteRow(gallery, actor(db, admin), 'g1')).resolves.toBeUndefined();
    expect(removed).toEqual([]);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it('a refused delete removes nothing', async () => {
    const { db, removed } = withStorage([{ data: stored, error: null }, { data: [], error: null }]);
    await expect(deleteRow(gallery, actor(db, admin), 'g1')).rejects.toMatchObject({ code: 'permission-denied' });
    expect(removed).toEqual([]);
  });

  it('a failed removal is logged, the delete still succeeds', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { db } = withStorage([{ data: stored, error: null }, { data: [{ id: 'g1' }], error: null }], { message: 'storage down' });
    await expect(deleteRow(gallery, actor(db, admin), 'g1')).resolves.toBeUndefined();
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it('a soft delete (owners or tenant scope) keeps the files', async () => {
    const owned = { ...gallery, entity: { ...gallery.entity, ownership: { ownerFields: ['createdById'] } } } as never;
    const { db, removed } = withStorage([{ data: [{ id: 'g1' }], error: null }]);
    await deleteRow(owned, actor(db, admin), 'g1');
    expect(removed).toEqual([]);
  });
});
