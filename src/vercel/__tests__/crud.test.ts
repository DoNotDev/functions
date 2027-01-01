/**
 * @fileoverview The Vercel CRUD route: which operation a request reaches, who its caller is, and
 * that the entities' access rules decide, whatever the request claims. The Firebase CRUD
 * functions run for real over a fake Firestore.
 */

import type { NextApiRequest, NextApiResponse } from 'next';

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

type Doc = Record<string, unknown>;

/** In-memory Firestore: one collection of documents by id. */
let docs: Map<string, Doc>;
let nextId = 0;
const collections = new Set<string>();

const docRef = (id: string) => ({
  id,
  get: async () => ({ exists: docs.has(id), id, data: () => docs.get(id) }),
  update: async (data: Doc) => void docs.set(id, { ...docs.get(id), ...data }),
  delete: async () => void docs.delete(id),
});
const mockDb = {
  collection: (name: string) => {
    collections.add(name);
    return {
      doc: (id?: string) => docRef(id ?? `minted-${++nextId}`),
      add: async (data: Doc) => {
        const id = `added-${++nextId}`;
        docs.set(id, data);
        return docRef(id);
      },
      where: () => ({ get: async () => ({ docs: [] }) }),
    };
  },
  getAll: async (...refs: { id: string }[]) =>
    refs.map((ref) => ({
      id: ref.id,
      exists: docs.has(ref.id),
      data: () => docs.get(ref.id),
    })),
  runTransaction: async (fn: (tx: unknown) => Promise<unknown>) =>
    fn({
      set: (ref: { id: string }, data: Doc) => void docs.set(ref.id, data),
      update: (ref: { id: string }, data: Doc) =>
        void docs.set(ref.id, { ...docs.get(ref.id), ...data }),
      delete: (ref: { id: string }) => void docs.delete(ref.id),
    }),
};

/** Tokens are `<uid>:<role>`; any other is refused, as an expired one is. */
const verifyIdToken = async (token: string) => {
  const [uid, role] = token.split(':');
  if (!role) throw new Error('expired');
  return { uid, role };
};

vi.mock('@donotdev/firebase/server', () => ({
  getFirebaseAdminFirestore: () => mockDb,
  getFirebaseAdminAuth: () => ({ verifyIdToken }),
}));

vi.stubEnv('DISABLE_RATE_LIMITING', 'true');
afterAll(() => void vi.unstubAllEnvs());

import { contractNoteEntity } from '@dndev/test-entities';

import { createVercelCrudFunctions } from '../crud';

const route = createVercelCrudFunctions({ contractNoteEntity });
const OWNER = 'owner-1:user';
const STRANGER = 'other-1:user';

/** Send one request to the route. */
async function send(body: unknown, token?: string, method = 'POST') {
  const answer = { status: 0, body: undefined as unknown };
  const res = {
    status: (status: number) => {
      answer.status = status;
      return res;
    },
    json: (value: unknown) => void (answer.body = value),
  };
  const headers =
    token === undefined ? {} : { authorization: `Bearer ${token}` };
  await route(
    {
      method,
      headers,
      body,
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as NextApiRequest,
    res as unknown as NextApiResponse
  );
  return answer;
}

beforeEach(() => {
  collections.clear();
  docs = new Map<string, Doc>([
    ['r1', { createdById: 'owner-1', body: 'a', status: 'available' }],
    ['r2', { createdById: 'other-1', body: 'b', status: 'available' }],
  ]);
});

describe('delete', () => {
  it('refuses a user without rights on the row, a guest too: nothing is deleted', async () => {
    const stranger = await send(
      { _functionName: 'delete_contract_notes', id: 'r1' },
      STRANGER
    );
    expect(stranger).toMatchObject({
      status: 403,
      body: { code: 'permission-denied' },
    });
    const guest = await send({
      _functionName: 'delete_contract_notes',
      id: 'r1',
    });
    expect([401, 403]).toContain(guest.status);
    expect(docs.has('r1')).toBe(true);
  });

  it('deletes for the row owner', async () => {
    expect(
      await send({ _functionName: 'delete_contract_notes', id: 'r1' }, OWNER)
    ).toMatchObject({ status: 200 });
    expect(docs.has('r1')).toBe(false);
  });
});

describe('create, update, get, bulk', () => {
  it('creates and updates over HTTP', async () => {
    const created = await send(
      { _functionName: 'create_contract_notes', payload: { body: 'x' } },
      OWNER
    );
    expect(created.status).toBe(200);
    expect([...docs.values()].some((doc) => doc.body === 'x')).toBe(true);
    const updated = await send(
      {
        _functionName: 'update_contract_notes',
        id: 'r1',
        payload: { body: 'new' },
      },
      OWNER
    );
    expect(updated.status).toBe(200);
    expect(docs.get('r1')?.body).toBe('new');
  });

  it('refuses an update of another user row and of a field above the caller role', async () => {
    const row = await send(
      {
        _functionName: 'update_contract_notes',
        id: 'r1',
        payload: { body: 'x' },
      },
      STRANGER
    );
    expect(row.status).toBe(403);
    const field = await send(
      {
        _functionName: 'update_contract_notes',
        id: 'r1',
        payload: { adminNote: 'x' },
      },
      OWNER
    );
    expect(field).toMatchObject({
      status: 403,
      body: { details: { field: 'adminNote' } },
    });
    expect(docs.get('r1')?.body).toBe('a');
  });

  it('reads a row at the role the entity asks for (`access.read: user`), a guest is refused', async () => {
    const read = { _functionName: 'get_contract_notes', id: 'r1' };
    expect(await send(read, OWNER)).toMatchObject({
      status: 200,
      body: { body: 'a' },
    });
    expect([401, 403]).toContain((await send(read)).status);
  });

  it('refuses a bulk holding one forbidden row, whole', async () => {
    const answer = await send(
      {
        _functionName: 'bulk_contract_notes',
        updates: [{ id: 'r1', patch: { body: 'x' } }],
        deletes: ['r2'],
      },
      OWNER
    );
    expect(answer.status).toBe(403);
    expect(docs.get('r1')?.body).toBe('a');
    expect(docs.has('r2')).toBe(true);
  });
});

describe('the request decides neither entity nor schema', () => {
  it('ignores a collection, schema or role sent by the client', async () => {
    const answer = await send(
      {
        _functionName: 'delete_contract_notes',
        id: 'r1',
        collection: 'users',
        schema: {},
        role: 'super',
      },
      STRANGER
    );
    expect(answer.status).not.toBe(200);
    expect(docs.has('r1')).toBe(true);
    expect(collections.has('users')).toBe(false);
  });

  it('refuses a name outside the entities, a missing one, a method other than POST', async () => {
    for (const name of ['delete_users', 'constructor', '__proto__']) {
      expect(
        (await send({ _functionName: name, id: 'r1' }, OWNER)).status
      ).toBe(404);
    }
    expect((await send({ id: 'r1' }, OWNER)).status).toBe(400);
    expect((await send(undefined, OWNER)).status).toBe(400);
    expect(
      (
        await send(
          { _functionName: 'get_contract_notes', id: 'r1' },
          OWNER,
          'GET'
        )
      ).status
    ).toBe(405);
  });
});

describe('caller', () => {
  it('refuses an invalid token instead of treating it as a guest', async () => {
    const payload = { body: 'x' };
    const invalid = await send(
      { _functionName: 'create_contract_notes', payload },
      'expired'
    );
    expect(invalid).toMatchObject({
      status: 401,
      body: { code: 'unauthenticated' },
    });
    expect(
      (await send({ _functionName: 'create_contract_notes', payload })).status
    ).toBe(200);
  });
});
