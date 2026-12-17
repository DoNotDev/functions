// packages/functions/src/firebase/crud/__tests__/deleteFiles.test.ts

/**
 * @fileoverview Firebase parity of the hard delete's file removal (rowFiles.ts): files are keyed
 * by the entity (`<collection>/[<tenant>/][<owner>/]…`), not the row, so the delete and the
 * bulk deletes read the row's upload values first and remove, from the project's bucket, the
 * files of the entity's collection the caller may remove (the admin SDK bypasses the storage
 * rules: the shared `uploadPathRefusal` is the check), except a file another document still
 * holds (the reference guard). A failed removal is logged, the delete still succeeds.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('firebase-functions/v2', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn() },
}));

type Doc = Record<string, unknown>;
let docs: Map<string, Doc>;
const deletedDocs: string[] = [];
const removedFiles: string[] = [];
let removeFails = false;

const docRef = (id: string) => ({
  id,
  get: async () => ({ exists: docs.has(id), id, data: () => docs.get(id) }),
  delete: async () => {
    deletedDocs.push(id);
    docs.delete(id);
  },
});
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const holderQueries: string[] = [];
const mockDb = {
  collection: () => ({
    doc: (id: string) => docRef(id),
    where: (field: string, op: string, values: unknown[]) => ({
      // findReferences (incoming references): none
      limit: () => ({ get: async () => ({ empty: true, size: 0 }) }),
      // the reference guard: documents still holding one of the deleted values
      get: async () => {
        holderQueries.push(`${field} ${op}`);
        const holds = (value: unknown) =>
          op === 'in'
            ? values.some((v) => same(v, value))
            : Array.isArray(value) && value.some((item) => values.some((v) => same(v, item)));
        return {
          docs: [...docs.values()].filter((doc) => holds(doc[field])).map((doc) => ({ get: (name: string) => doc[name] })),
        };
      },
    }),
  }),
  getAll: async (...refs: { id: string }[]) =>
    refs.map((ref) => ({ id: ref.id, exists: docs.has(ref.id), data: () => docs.get(ref.id) })),
  runTransaction: async (fn: (tx: unknown) => Promise<unknown>) =>
    fn({
      set: () => undefined,
      update: () => undefined,
      delete: (ref: { id: string }) => void docs.delete(ref.id),
    }),
};

vi.mock('@donotdev/firebase/server', () => ({
  getFirebaseAdminFirestore: () => mockDb,
  getFirebaseAdminApp: async () => ({}),
}));
vi.mock('firebase-admin/storage', () => ({
  getStorage: () => ({
    bucket: () => ({
      name: 'proj.appspot.com',
      file: (path: string) => ({
        delete: async () => {
          if (removeFails) throw new Error('storage down');
          removedFiles.push(path);
        },
      }),
    }),
  }),
}));

import { createSchemas, defineEntity } from '@donotdev/core/server';

import { bulkEntityLogicFactory } from '../bulk';
import { deleteEntityLogicFactory } from '../delete';
import { firebaseFileOfUrl } from '../rowFiles';

const url = (path: string, bucket = 'proj.appspot.com') =>
  `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encodeURIComponent(path)}?alt=media&token=t`;

/** Owned rows: users write their own, files in their uid folder */
const album = defineEntity({
  name: 'FbDeleteAlbum',
  collection: 'fb_delete_albums',
  access: { create: 'user', read: 'guest', update: 'user', delete: 'user' },
  ownership: { ownerFields: ['createdById'] },
  fields: {
    cover: { name: 'cover', label: 'Cover', type: 'image', visibility: 'guest' },
    pictures: { name: 'pictures', label: 'Pictures', type: 'images', visibility: 'guest' },
  },
});
const schemas = createSchemas(album);

const ctxOf = (userRole: string, uid: string) =>
  ({
    uid,
    userRole,
    caller: { uid, role: userRole, tier: 'free', memberships: [] },
    request: { rawRequest: { get: () => undefined } },
  }) as never;
const owner = ctxOf('user', 'u1');
const admin = ctxOf('admin', 'a1');

beforeEach(() => {
  docs = new Map<string, Doc>([
    [
      'r1',
      {
        createdById: 'u1',
        status: 'available',
        cover: url('fb_delete_albums/u1/cover.webp'),
        pictures: [
          { fullUrl: url('fb_delete_albums/u1/full.webp'), thumbUrl: url('fb_delete_albums/u1/thumb.webp') },
          url('fb_delete_albums/u2/theirs.webp'),
          url('fb_delete_albums/u1/elsewhere.webp', 'other-project.appspot.com'),
        ],
      },
    ],
  ]);
  deletedDocs.length = 0;
  removedFiles.length = 0;
  holderQueries.length = 0;
  removeFails = false;
});

describe('firebaseFileOfUrl', () => {
  it('bucket and decoded path of a download URL; null for any other URL', () => {
    expect(firebaseFileOfUrl(url('a/b c.webp'))).toEqual({ bucket: 'proj.appspot.com', path: 'a/b c.webp' });
    expect(firebaseFileOfUrl('https://cdn.example.com/a.webp')).toBeNull();
    expect(firebaseFileOfUrl('not a url')).toBeNull();
  });
});

describe('delete: the files of the deleted row', () => {
  const remove = deleteEntityLogicFactory(album.collection, album as never);

  it("removes the owner's files of the collection in the project's bucket, never another owner's or bucket's", async () => {
    await remove({ id: 'r1' }, owner);
    expect(deletedDocs).toEqual(['r1']);
    expect(removedFiles.sort()).toEqual(['fb_delete_albums/u1/cover.webp', 'fb_delete_albums/u1/full.webp', 'fb_delete_albums/u1/thumb.webp']);
  });

  it('an admin removes every file of the collection (its row read for them)', async () => {
    await remove({ id: 'r1' }, admin);
    expect(removedFiles).toContain('fb_delete_albums/u2/theirs.webp');
    expect(removedFiles).not.toContain('fb_delete_albums/u1/elsewhere.webp');
  });

  it('an admin deleting a missing row is not refused (as before)', async () => {
    await expect(remove({ id: 'missing' }, admin)).resolves.toEqual({ success: true });
    expect(removedFiles).toEqual([]);
  });

  it('a file another document still holds is kept (one reference query per upload field)', async () => {
    const shared = docs.get('r1')!.cover;
    docs.set('r2', { createdById: 'u1', status: 'available', cover: shared, pictures: [] });
    await remove({ id: 'r1' }, owner);
    expect(removedFiles).not.toContain('fb_delete_albums/u1/cover.webp');
    expect(removedFiles).toContain('fb_delete_albums/u1/full.webp');
    expect(holderQueries.sort()).toEqual(['cover in', 'pictures array-contains-any']);
  });

  it('a failed removal is logged, the delete still succeeds', async () => {
    removeFails = true;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(remove({ id: 'r1' }, owner)).resolves.toEqual({ success: true });
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});

describe('bulk deletes: the files of the deleted rows', () => {
  const bulk = bulkEntityLogicFactory(
    album.collection,
    schemas.create as never,
    schemas.draft as never,
    schemas.update as never,
    { create: 'user', update: 'user', delete: 'user' },
    album as never
  );

  it('a file of a deleted row that a remaining row holds is kept', async () => {
    docs.set('r2', { createdById: 'u1', status: 'available', pictures: [(docs.get('r1')!.pictures as unknown[])[0]] });
    await bulk({ deletes: ['r1'] }, owner);
    expect(removedFiles.sort()).toEqual(['fb_delete_albums/u1/cover.webp']);
  });

  it('removes them after the transaction', async () => {
    await bulk({ deletes: ['r1'] }, owner);
    expect(docs.has('r1')).toBe(false);
    expect(removedFiles.sort()).toEqual(['fb_delete_albums/u1/cover.webp', 'fb_delete_albums/u1/full.webp', 'fb_delete_albums/u1/thumb.webp']);
  });
});
