/**
 * @fileoverview Unique-key checks of the Supabase create / update handlers
 * @description Same rule as the generated unique index: a soft-deleted row (`REMOVED_STATUS`)
 * is gone and never holds a key; any other row does (`already-exists`). The base handler
 * wrapper is stubbed (inner logic called directly); the table is an in-memory stub that
 * applies the handlers' `eq` / `neq` filters.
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

// Import after mocks so the handler modules pick them up.
import { createSchemas } from '@donotdev/core/server';

import { createSupabaseCreateEntity } from '../crud/create.js';
import { createSupabaseUpdateEntity } from '../crud/update.js';
import { uniqueCodeEntity } from '@dndev/test-entities';

const schemas = createSchemas(uniqueCodeEntity);

/** Stored rows of the in-memory table. */
let rows: Array<Record<string, unknown>> = [];

/** In-memory PostgREST stub: select / eq / neq / limit / single, insert, update. */
function table() {
  const filters: Array<(row: Record<string, unknown>) => boolean> = [];
  let write: { kind: 'insert' | 'update'; values: Record<string, unknown> } | null = null;
  const matching = () => rows.filter((row) => filters.every((keep) => keep(row)));
  const self: Record<string, unknown> = {
    select: () => self,
    eq: (column: string, value: unknown) => {
      filters.push((row) => row[column] === value);
      return self;
    },
    neq: (column: string, value: unknown) => {
      filters.push((row) => row[column] !== value);
      return self;
    },
    limit: async (n: number) => ({ data: matching().slice(0, n), error: null }),
    insert: (values: Record<string, unknown>) => {
      write = { kind: 'insert', values };
      return self;
    },
    update: (values: Record<string, unknown>) => {
      write = { kind: 'update', values };
      return self;
    },
    single: async () => {
      if (write?.kind === 'insert') {
        const row = { id: `n${rows.length + 1}`, ...write.values };
        rows.push(row);
        return { data: row, error: null };
      }
      const [row] = matching();
      if (write?.kind === 'update' && row) Object.assign(row, write.values);
      return { data: row ?? null, error: row ? null : { code: 'PGRST116', message: 'No rows' } };
    },
  };
  return self;
}
const ctx = { uid: 'u1', userRole: 'admin', headers: new Headers(), supabaseAdmin: { from: () => table() } };

const create = createSupabaseCreateEntity(
  'unique_codes',
  schemas.create as never,
  schemas.draft as never,
  'guest'
) as unknown as (data: unknown, context: unknown) => Promise<Record<string, unknown>>;
const update = createSupabaseUpdateEntity(
  'unique_codes',
  schemas.update as never,
  schemas.draft as never,
  'guest'
) as unknown as (data: unknown, context: unknown) => Promise<Record<string, unknown>>;

describe('Supabase CRUD functions: unique keys ignore soft-deleted rows', () => {
  beforeEach(() => {
    rows = [];
  });

  it('create: a live row holds its key (case-insensitive), a deleted one does not', async () => {
    rows.push({ id: 'd1', code: 'abc', status: 'deleted' });
    await expect(create({ payload: { code: 'ABC' } }, ctx)).resolves.toBeDefined();
    await expect(create({ payload: { code: 'Abc' } }, ctx)).rejects.toMatchObject({ code: 'already-exists' });
  });

  it('create: a draft holds its key unless skipForDrafts', async () => {
    rows.push({ id: 'r1', code: 'kept', status: 'draft' });
    await expect(create({ payload: { code: 'KEPT' } }, ctx)).rejects.toMatchObject({ code: 'already-exists' });
  });

  it('update: changing a key to the one of a deleted row is allowed, to a live row is refused', async () => {
    rows.push(
      { id: 'u1', code: 'mine', status: 'available' },
      { id: 'd1', code: 'gone', status: 'deleted' },
      { id: 'l1', code: 'taken', status: 'available' }
    );
    await expect(update({ id: 'u1', payload: { code: 'GONE' } }, ctx)).resolves.toBeDefined();
    await expect(update({ id: 'u1', payload: { code: 'Taken' } }, ctx)).rejects.toMatchObject({ code: 'already-exists' });
  });
});
