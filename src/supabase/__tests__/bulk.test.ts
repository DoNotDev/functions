/**
 * @fileoverview Unit tests of the Supabase bulk function: a delete is the soft delete of the
 * entity when a single one is, unique keys are stored lowercased, a row the caller does not
 * reach refuses the bulk before `crud_bulk`.
 */

import { describe, expect, it, vi } from 'vitest';

import { defineEntity } from '@donotdev/core/server';
import type { BulkResponse, Caller } from '@donotdev/core/server';

vi.mock('../crud/handler.js', () => ({
  crudFunction: (
    _target: unknown,
    _op: unknown,
    _name: unknown,
    _schema: unknown,
    logic: unknown
  ) => logic,
}));

import { createSupabaseBulkEntity } from '../crud/bulk.js';
import type { WriteActor } from '../crud/write.js';

const text = (name: string) => ({
  name,
  label: name,
  type: 'text' as const,
  visibility: 'user' as const,
});
const access = {
  create: 'user',
  read: 'user',
  update: 'user',
  delete: 'user',
} as const;
const owned = defineEntity({
  name: 'BulkOwned',
  collection: 'bulk_owned',
  access,
  ownership: { ownerFields: ['createdById'] },
  uniqueKeys: [{ fields: ['code'] }],
  fields: { code: text('code') },
});
const plain = defineEntity({
  name: 'BulkPlain',
  collection: 'bulk_plain',
  access: { ...access, update: 'admin', delete: 'admin' },
  fields: { code: text('code') },
});

const caller: Caller = {
  uid: 'u1',
  role: 'admin',
  tier: 'free',
  memberships: [],
};

/** Runs a bulk against stored rows; returns its answer and the `crud_bulk` arguments. */
async function run(
  entity: typeof owned | typeof plain,
  ops: unknown,
  rows: Record<string, unknown>[]
) {
  const sent: Record<string, unknown>[] = [];
  const db = {
    from: () => ({
      select: () => ({
        in: async (_column: string, ids: string[]) => ({
          data: rows.filter((row) => ids.includes(String(row.id))),
          error: null,
        }),
      }),
    }),
    rpc: async (_name: string, args: Record<string, unknown>) => {
      sent.push(args);
      const updates = args.p_updates as { id: string }[];
      return {
        data: {
          inserted_ids: [],
          updated_ids: updates.map(({ id }) => id),
          deleted_ids: args.p_deletes,
        },
        error: null,
      };
    },
  };
  const logic = createSupabaseBulkEntity(entity) as unknown as (
    data: unknown,
    actor: WriteActor
  ) => Promise<BulkResponse>;
  return { sent, answer: logic(ops, { caller, db: db as never }) };
}

describe('createSupabaseBulkEntity', () => {
  it('soft-deletes the rows of an entity with owners, under the status read', async () => {
    const { answer, sent } = await run(
      owned,
      { updates: [{ id: 'a', patch: { code: 'ABC' } }], deletes: ['b'] },
      [
        { id: 'a', status: 'available', code: 'x' },
        { id: 'b', status: 'draft', code: 'y' },
      ]
    );
    await expect(answer).resolves.toEqual({
      insertedIds: [],
      updatedIds: ['a'],
      deletedIds: ['b'],
    });
    expect(sent[0]).toMatchObject({
      p_updates: [
        { id: 'a', patch: { code: 'abc' } },
        { id: 'b', patch: { status: 'deleted' } },
      ],
      p_deletes: [],
      p_expected_statuses: { a: 'available', b: 'draft' },
    });
  });

  it('refuses the bulk when a row to soft-delete is hidden from the caller or missing', async () => {
    const { answer, sent } = await run(owned, { deletes: ['nope'] }, []);
    await expect(answer).rejects.toMatchObject({ code: 'permission-denied' });
    expect(sent).toEqual([]);
  });

  it('deletes the rows of any other entity', async () => {
    const { answer, sent } = await run(plain, { deletes: ['b'] }, [
      { id: 'b', status: 'available' },
    ]);
    await expect(answer).resolves.toMatchObject({ deletedIds: ['b'] });
    expect(sent[0]).toMatchObject({ p_updates: [], p_deletes: ['b'] });
  });
});
