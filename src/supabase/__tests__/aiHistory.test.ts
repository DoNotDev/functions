/**
 * @fileoverview The history of an account's conversations on Postgres: read whole, whatever the
 * row cap of the data API.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { expect, it } from 'vitest';

import { AI_STORAGE } from '@donotdev/core/server';

import { createPostgresAIStores } from '../ai/postgresStores.js';

const SUB = '11111111-1111-4111-8111-111111111111';
const AT = '2026-12-09T10:00:00.000Z';
const CAP = 2;

const conversation = (context_id: string) => ({
  context_id,
  created_by_id: SUB,
  started_at: AT,
  last_at: AT,
  turns: 3,
  routes: 0,
  ratings_up: 0,
  ratings_down: 0,
});
const turns = ['a', 'b'].flatMap((context_id) =>
  [1, 2, 3].map((seq) => ({ context_id, seq, at: AT, text: `${context_id}${seq}`, reply: null, rating: null }))
);

/** A data API that answers at most `CAP` turns per request. */
function cappedClient(): SupabaseClient {
  const from = (table: string) => {
    let start = 0;
    const query: Record<string, unknown> = {
      range: (first: number) => {
        start = first;
        return query;
      },
      then: (resolve: (value: unknown) => unknown) =>
        resolve(
          table === AI_STORAGE.CONVERSATIONS
            ? { data: [conversation('a'), conversation('b')], error: null }
            : { data: turns.slice(start, start + CAP), count: turns.length, error: null }
        ),
    };
    for (const method of ['select', 'eq', 'in', 'not', 'or', 'order', 'limit']) query[method] = () => query;
    return query;
  };
  return { from } as unknown as SupabaseClient;
}

it('history returns every message past the row cap of the data API', async () => {
  const history = await createPostgresAIStores(cappedClient(), 'shop').turns.history(SUB, 10);
  expect(history.map(({ messages }) => messages.map(({ text }) => text))).toEqual([
    ['a1', 'a2', 'a3'],
    ['b1', 'b2', 'b3'],
  ]);
});
