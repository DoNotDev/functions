/**
 * @fileoverview Unit tests for `createEntityStore`: field mapping both ways,
 * no row filter in code (the client's database rules decide), unknown fields (queries rejected, writes logged), single-row `find`, writes.
 */

import { conditionalAddressEntity, piiSecretEntity, readProductEntity, weightedProductEntity as entity } from '@dndev/test-entities';
import { describe, it, expect, vi } from 'vitest';


import { createEntityStore } from '../crud/entityStore.js';

type Call = [string, ...unknown[]];

/**
 * Records every builder call; awaiting a write query (insert / update) resolves to
 * `result`, a read to `stored` when given (the rows an update reads first), else `result`.
 */
function fakeClient(
  result: { data: unknown; error: { message: string } | null },
  stored?: Record<string, unknown>[]
) {
  const calls: Call[] = [];
  const newQuery = () => {
    const query: Record<string, unknown> = {};
    let writes = false;
    for (const m of ['select', 'insert', 'update', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not', 'contains', 'or', 'ilike', 'order', 'limit']) {
      query[m] = (...args: unknown[]) => {
        calls.push([m, ...args]);
        if (m === 'insert' || m === 'update') writes = true;
        return query;
      };
    }
    query.then = (resolve: (r: unknown) => unknown) =>
      Promise.resolve(!writes && stored ? { data: stored, error: null } : result).then(resolve);
    return query;
  };
  const client = {
    from: (table: string) => {
      calls.push(['from', table]);
      return newQuery();
    },
  };
  return { client: client as never, calls };
}


describe('createEntityStore', () => {
  it('lists with entity names in, snake_case columns out, no row filter of its own', async () => {
    const { client, calls } = fakeClient({ data: [{ id: 'p1', name: 'A', weight_grams: 50 }], error: null });
    const rows = await createEntityStore(client, entity).list({
      where: [['brandId', 'in', ['b1']]],
      select: ['name', 'weightGrams'],
      orderBy: [['name', 'asc']],
    });
    expect(rows).toEqual([{ id: 'p1', name: 'A', weightGrams: 50 }]);
    expect(calls).toEqual([
      ['from', 'weighted_products'],
      ['select', 'id, name, weight_grams'],
      ['in', 'brand_id', ['b1']],
      ['order', 'name', { ascending: true }],
    ]);
  });

  it('read conditions are the database\'s: no filter added (access.readWhen)', async () => {
    const { client, calls } = fakeClient({ data: [], error: null });
    await createEntityStore(client, readProductEntity).list();
    expect(calls.slice(2)).toEqual([]);
  });

  it('contains: a part of a text, any case (ILIKE, the part\'s \\ % _ escaped)', async () => {
    const { client, calls } = fakeClient({ data: [], error: null });
    await createEntityStore(client, entity).list({ where: [['name', 'contains', '50%_off\\']] });
    expect(calls).toContainEqual(['ilike', 'name', '%50\\%\\_off\\\\%']);
  });

  it('rejects query fields the entity does not define; writes log them, not written (CRUD rule 8)', async () => {
    const { client, calls } = fakeClient({ data: [], error: null });
    await expect(createEntityStore(client, entity).list({ where: [['price', '==', 1]] })).rejects.toThrow("unknown field 'price'");
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await createEntityStore(client, entity).insert([{ name: 'A', price: 1 } as never]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('price'));
    expect(calls).toContainEqual(['insert', [{ name: 'A', status: 'available' }]]);
    warn.mockRestore();
  });

  it('find returns null, one row, or fails on several', async () => {
    const none = fakeClient({ data: [], error: null });
    expect(await createEntityStore(none.client, entity).get('p1')).toBeNull();
    const two = fakeClient({ data: [{ id: 'a' }, { id: 'b' }], error: null });
    await expect(createEntityStore(two.client, entity).find({ where: [['name', '==', 'A']] })).rejects.toThrow('more than one row');
  });

  it('insert and update map keys, skip undefined, return stored rows', async () => {
    const { client, calls } = fakeClient({ data: [{ id: 'p1', weight_grams: 10 }], error: null });
    const store = createEntityStore(client, entity);
    expect(await store.insert([{ weightGrams: 10, name: 'A', brandId: undefined }])).toEqual([{ id: 'p1', weightGrams: 10 }]);
    await store.update([['id', '==', 'p1']], { weightGrams: 10 });
    expect(calls).toContainEqual(['insert', [{ weight_grams: 10, name: 'A', status: 'available' }]]);
    expect(calls).toContainEqual(['update', { weight_grams: 10 }]);
    expect(calls).toContainEqual(['eq', 'id', 'p1']);
    await expect(store.update([], { weightGrams: 1 })).rejects.toThrow('update without a condition');
  });

  it('validates writes with the schema of their status and writes the parse output', async () => {
    const { client, calls } = fakeClient({ data: [], error: null }, [{ id: 'p1', name: 'A', status: 'available' }]);
    const store = createEntityStore(client, entity);
    await expect(store.insert([{ weightGrams: 1 } as never])).rejects.toMatchObject({ code: 'invalid-argument' });
    await expect(store.insert([{ name: 'A', weightGrams: 'x' } as never])).rejects.toMatchObject({ code: 'invalid-argument' });
    await store.insert([{ status: 'draft', weightGrams: 2 }]);
    expect(calls).toContainEqual(['insert', [{ status: 'draft', weight_grams: 2 }]]);
    await expect(store.insert([{ status: 'draft', weightGrams: 'x' } as never])).rejects.toMatchObject({ code: 'invalid-argument' });
    await store.update([['id', '==', 'p1']], { paidAt: '2026-11-17T10:00:00.000Z' });
    expect(calls).toContainEqual(['update', { paid_at: '2026-11-17T10:00:00.000Z' }]);
    await expect(store.update([['id', '==', 'p1']], { name: '' })).rejects.toMatchObject({ code: 'invalid-argument' });
    await store.update([['id', '==', 'p1']], { status: 'draft', name: null });
    expect(calls).toContainEqual(['update', { status: 'draft', name: null }]);
    await expect(store.insert([{ name: 'A', createdAt: '2026-01-01' } as never])).resolves.toEqual([]);
    expect(calls).toContainEqual(['insert', [{ name: 'A', status: 'available' }]]);
  });

  it('keeps a caller-chosen insert id (minted ids other rows reference)', async () => {
    const { client, calls } = fakeClient({ data: [], error: null });
    await createEntityStore(client, entity).insert([{ id: 'line-1', name: 'A' }, { name: 'B' }]);
    expect(calls).toContainEqual(['insert', [{ id: 'line-1', name: 'A', status: 'available' }, { name: 'B', status: 'available' }]]);
  });

  it('update: the stored status decides the schema; publishing a draft checks the whole row', async () => {
    const draft = fakeClient({ data: [], error: null }, [{ id: 'p1', name: 'A', status: 'draft' }]);
    await createEntityStore(draft.client, entity).update([['id', '==', 'p1']], { name: null });
    expect(draft.calls).toContainEqual(['update', { name: null }]);
    expect(draft.calls).toContainEqual(['in', 'id', ['p1']]);
    const empty = fakeClient({ data: [], error: null }, [{ id: 'p1', name: null, status: 'draft' }]);
    await expect(createEntityStore(empty.client, entity).update([['id', '==', 'p1']], { status: 'available' })).rejects.toMatchObject({ code: 'invalid-argument' });
    expect(empty.calls.some(([m]) => m === 'update')).toBe(false);
    await createEntityStore(empty.client, entity).update([['id', '==', 'p1']], { status: 'deleted' });
    expect(empty.calls).toContainEqual(['update', { status: 'deleted' }]);
    const filled = fakeClient({ data: [], error: null }, [{ id: 'p1', name: 'A', status: 'draft' }]);
    await createEntityStore(filled.client, entity).update([['id', '==', 'p1']], { status: 'available' });
    expect(filled.calls).toContainEqual(['update', { status: 'available' }]);
    const none = fakeClient({ data: [], error: null }, []);
    expect(await createEntityStore(none.client, entity).update([['id', '==', 'p9']], { name: 'B' })).toEqual([]);
    expect(none.calls.some(([m]) => m === 'update')).toBe(false);
  });

  it('a field its conditions require on the row is demanded: insert, publish, and the patch that empties it', async () => {
    const refused = { code: 'invalid-argument' };
    const insert = fakeClient({ data: [], error: null });
    const inserts = createEntityStore(insert.client, conditionalAddressEntity);
    await expect(inserts.insert([{ sameAddress: false, review: 'ok' }])).rejects.toMatchObject(refused);
    expect(insert.calls.some(([m]) => m === 'insert')).toBe(false);
    await inserts.insert([{ sameAddress: true }, { sameAddress: false, city: 'Lyon', review: 'ok' }, { status: 'draft', sameAddress: false }]);
    expect(insert.calls.some(([m]) => m === 'insert')).toBe(true);

    const draft = fakeClient({ data: [], error: null }, [{ id: 'a1', same_address: false, review: 'ok', city: null, status: 'draft' }]);
    const drafts = createEntityStore(draft.client, conditionalAddressEntity);
    await expect(drafts.update([['id', '==', 'a1']], { status: 'available' })).rejects.toMatchObject(refused);
    await drafts.update([['id', '==', 'a1']], { status: 'available', city: 'Lyon' });
    expect(draft.calls).toContainEqual(['update', { status: 'available', city: 'Lyon' }]);

    const filled = fakeClient({ data: [], error: null }, [{ id: 'a1', same_address: false, review: 'ok', city: 'Lyon', status: 'available' }]);
    await expect(createEntityStore(filled.client, conditionalAddressEntity).update([['id', '==', 'a1']], { city: null })).rejects.toMatchObject(refused);
    const missing = fakeClient({ data: [], error: null }, [{ id: 'a1', same_address: false, review: 'ok', city: null, status: 'available' }]);
    await createEntityStore(missing.client, conditionalAddressEntity).update([['id', '==', 'a1']], { note: 'n' });
    expect(missing.calls).toContainEqual(['update', { note: 'n' }]);
  });

  it('encrypts PII fields on write, decrypts them on read, refuses to run without the security context', async () => {
    const security = {
      encryptPii: (row: Record<string, unknown>) => ({ ...row, secret: `enc(${String(row.secret)})` }),
      decryptPii: (row: Record<string, unknown>) => ({ ...row, secret: String(row.secret).slice(4, -1) }),
      audit: vi.fn(),
    } as never;
    const { client, calls } = fakeClient({ data: [{ id: 's1', secret: 'enc(x)' }], error: null });
    const store = createEntityStore(client, piiSecretEntity, { security });
    const row = await store.insert([{ secret: 'x' }]);
    expect(JSON.stringify(calls.find(([m]) => m === 'insert'))).toContain('"secret":"enc(x)"');
    expect(row[0]).toMatchObject({ secret: 'x' });
    expect(() => createEntityStore(client, piiSecretEntity)).toThrow(/piiFields/);
  });

  it('an update reaches every matching row: read by pages of 1000, written 200 ids at a time', async () => {
    const rows = Array.from({ length: 1201 }, (_, i) => ({ id: `p${String(i).padStart(5, '0')}`, name: 'A', status: 'available' }));
    const pages = [rows.slice(0, 1000), rows.slice(1000)];
    const writtenIds: string[] = [];
    const reads: unknown[] = [];
    const client = {
      from: () => {
        let ids: string[] | null = null;
        let writes = false;
        const query: Record<string, unknown> = {};
        for (const m of ['select', 'eq', 'order', 'limit', 'update', 'gt', 'in']) {
          query[m] = (...args: unknown[]) => {
            if (m === 'update') writes = true;
            if (m === 'in') ids = args[1] as string[];
            if (m === 'gt') reads.push(args);
            return query;
          };
        }
        query.then = (resolve: (r: unknown) => unknown) => {
          if (writes) writtenIds.push(...(ids ?? []));
          if (writes) expect(ids?.length).toBeLessThanOrEqual(200);
          return Promise.resolve({ data: writes ? (ids ?? []).map((id) => ({ id })) : pages.shift(), error: null }).then(resolve);
        };
        return query;
      },
    } as never;
    const updated = await createEntityStore(client, entity).update([['name', '==', 'A']], { name: 'B' });
    expect(updated).toHaveLength(1201);
    expect(writtenIds).toEqual(rows.map((row) => row.id));
    expect(reads).toEqual([['id', 'p00999']]);
  });

  it('surfaces database errors', async () => {
    const { client } = fakeClient({ data: null, error: { message: 'boom' } });
    await expect(createEntityStore(client, entity).list()).rejects.toThrow('list weighted_products: boom');
  });
});
