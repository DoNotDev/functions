// packages/functions/src/shared/crud/__tests__/cursor.test.ts
// The keyset cursor of server lists: round trip, a client's garbage refused (invalid-argument),
// the PostgREST filter quoting the client's values and refusing a column that is not a name.

import { describe, expect, it } from 'vitest';

import { decodeCursor, encodeCursor, keysetFilter } from '../cursor';

describe('keyset cursor', () => {
  it('decodes what it encodes; anything else is invalid-argument', () => {
    const cursor = encodeCursor('r1', { createdAt: '2026-12-09T10:00:00Z' });
    expect(decodeCursor(cursor)).toEqual({ id: 'r1', orderBy: { createdAt: '2026-12-09T10:00:00Z' } });
    for (const bad of ['not a cursor', Buffer.from('{"id":1,"orderBy":{}}').toString('base64')])
      expect(() => decodeCursor(bad)).toThrow(expect.objectContaining({ code: 'invalid-argument' }));
  });

  it('rows past the value, or equal and past the id; values quoted', () => {
    const cursor = { id: 'k"1', orderBy: { language: 'en,x)' } };
    expect(keysetFilter('language', true, 'language', cursor, 'key')).toBe(
      'language.gt."en,x)",and(language.eq."en,x)",key.gt."k\\"1")'
    );
    expect(keysetFilter('created_at', false, 'createdAt', { id: 'a', orderBy: { createdAt: 'T' } })).toBe(
      'created_at.lt."T",and(created_at.eq."T",id.gt."a")'
    );
  });

  it('refuses a cursor without the order value and a column that is not a name', () => {
    expect(() => keysetFilter('seq', true, 'seq', { id: '1', orderBy: {} })).toThrow(
      expect.objectContaining({ code: 'invalid-argument' })
    );
    expect(() => keysetFilter('a,b', true, 'a', { id: '1', orderBy: { a: 1 } })).toThrow(
      expect.objectContaining({ code: 'invalid-argument' })
    );
  });
});
