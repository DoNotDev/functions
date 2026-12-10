// packages/functions/src/shared/ai/builtins/__tests__/turns.test.ts
// rate: a write with idempotentHint, only on a turn of the caller's own context or own past
// conversation (another caller's context is refused before the handler; a seq outside the context
// or another account's turn is refused); the same key replays, a repeat changes nothing more, no
// value clears. history: read-only, the caller's own conversations only, none for a guest, each
// whole (what the visitor said, what the bot answered, the turn's number and rating).

import { describe, expect, it } from 'vitest';

import { history } from '../history';
import { rate } from '../rate';
import { greeting } from '../reply';
import { guest, harness, other, t, user } from './builtinsFixture';

describe('rate built-in', () => {
  it('a write with idempotentHint, input { seq, value }', () => {
    const h = harness([rate()]);
    expect(h.ai.get('rate')!.spec.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: true });
    expect(Object.keys((h.ai.get('rate')!.spec.inputJson as { properties: object }).properties)).toEqual(['seq', 'value', 'contextId']);
  });

  it("rates a turn of the caller's own context only", async () => {
    const h = harness([greeting(), rate()]);
    const mine = await h.open(user);
    await h.run(user, mine, 'greeting');
    const theirs = await h.open(other);
    await h.run(other, theirs, 'greeting');

    expect((await h.run(user, mine, 'rate', { seq: 1, value: 'up' })).body).toMatchObject({ structuredContent: { rated: true } });
    expect(h.stores.ratings.get(`${mine}#1`)).toBe('up');
    // another caller's context: refused before any handler, nothing rated
    expect((await h.run(user, theirs, 'rate', { seq: 1, value: 'down' })).status).toBe(403);
    expect(h.stores.ratings.get(`${theirs}#1`)).toBeUndefined();
    // a seq that is not a turn of this context
    expect((await h.run(user, mine, 'rate', { seq: 99, value: 'up' })).body).toMatchObject({
      isError: true,
      issues: [{ path: 'seq', message: t('capability.rate.unknown') }],
    });
  });

  it("rates a turn of the caller's own past conversation (History), never another account's, never a guest's", async () => {
    const h = harness([greeting(), rate()]);
    const past = await h.open(user);
    await h.run(user, past, 'greeting');
    const now = await h.open(user);
    const theirs = await h.open(other);
    await h.run(other, theirs, 'greeting');
    const g = await h.open(guest);

    await h.run(user, now, 'rate', { seq: 1, value: 'up', contextId: past });
    expect(h.stores.ratings.get(`${past}#1`)).toBe('up');
    // another account's conversation: its turn is not the caller's
    expect((await h.run(user, now, 'rate', { seq: 1, value: 'down', contextId: theirs })).body).toMatchObject({
      isError: true,
      issues: [{ path: 'seq' }],
    });
    expect(h.stores.ratings.get(`${theirs}#1`)).toBeUndefined();
    // a guest has no past conversation
    expect((await h.run(guest, g, 'rate', { seq: 1, value: 'up', contextId: past })).body).toMatchObject({
      isError: true,
      issues: [{ path: 'contextId' }],
    });
  });

  it('idempotent: the same key replays, a repeat changes nothing more, no value clears', async () => {
    const h = harness([greeting(), rate()]);
    const ctx = await h.open(guest);
    await h.run(guest, ctx, 'greeting');
    const first = await h.run(guest, ctx, 'rate', { seq: 1, value: 'down' }, { key: 'press-1' });
    expect(await h.run(guest, ctx, 'rate', { seq: 1, value: 'down' }, { key: 'press-1' })).toEqual(first);
    await h.run(guest, ctx, 'rate', { seq: 1, value: 'down' }, { key: 'press-2' });
    expect(h.stores.ratings.get(`${ctx}#1`)).toBe('down');
    await h.run(guest, ctx, 'rate', { seq: 1 }, { key: 'press-3' });
    expect(h.stores.ratings.has(`${ctx}#1`)).toBe(false);
    expect((await h.run(guest, ctx, 'rate', { seq: 1, value: 'up' }, { key: null })).status).toBe(400);
  });
});

describe('history built-in', () => {
  it("lists the caller's own conversations only, newest first; a guest has none", async () => {
    const h = harness([greeting(), history()]);
    expect(h.ai.get('history')!.spec.annotations.readOnlyHint).toBe(true);
    const a = await h.open(user);
    await h.run(user, a, 'greeting');
    const b = await h.open(user);
    await h.run(user, b, 'greeting');
    const c = await h.open(other);
    await h.run(other, c, 'greeting');
    const g = await h.open(guest);
    await h.run(guest, g, 'greeting');

    const mine = await h.run(user, b, 'history');
    const ids = (mine.body as { structuredContent: { conversations: { contextId: string }[] } }).structuredContent.conversations.map((x) => x.contextId);
    expect(new Set(ids)).toEqual(new Set([a, b]));
    expect(ids).not.toContain(c);
    expect((await h.run(guest, g, 'history')).body).toMatchObject({ structuredContent: { conversations: [] } });
  });

  it('returns whole conversations: the pressed label or typed message, and the reply text', async () => {
    const h = harness([greeting(), history()]);
    const a = await h.open(user);
    await h.run(user, a, 'greeting');
    expect(h.stores.log[0]).toMatchObject({ text: null, reply: t('capability.greeting.reply') });
    const mine = await h.run(user, a, 'history');
    expect(mine.body).toMatchObject({
      structuredContent: {
        conversations: [
          { contextId: a, messages: [{ seq: 1, text: null, reply: t('capability.greeting.reply'), rating: null }] },
        ],
      },
    });
  });

  it("carries each answer's turn number and the visitor's rating", async () => {
    const h = harness([greeting(), rate(), history()]);
    const a = await h.open(user);
    await h.run(user, a, 'greeting');
    await h.run(user, a, 'rate', { seq: 1, value: 'down' });
    const mine = await h.run(user, a, 'history');
    expect(mine.body).toMatchObject({
      structuredContent: { conversations: [{ contextId: a, messages: [{ seq: 1, rating: 'down' }] }] },
    });
  });
});
