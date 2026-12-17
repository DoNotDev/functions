// packages/functions/src/shared/__tests__/rowFiles.test.ts

/**
 * @fileoverview The files of hard-deleted rows (shared/crud/rowFiles.ts): a row's upload values
 * (image URLs, Pictures, public file URLs, private paths) located in their field's bucket, kept
 * only when the caller may remove them (`uploadPathRefusal`, op `remove`): a value naming
 * another collection's or another owner's file is never removed, nor a file a remaining row
 * still holds (one reference query per upload field). A failed removal is logged, never thrown.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { defineEntity } from '@donotdev/core/server';
import type { Caller, UploadStorageRule } from '@donotdev/core/server';

import { heldRowFiles, removableRowFiles, removeFilesOfDeletedRows, removeRowFiles, uploadFieldsOf } from '../crud/rowFiles.js';

const BASE = 'https://x.supabase.co/storage/v1/object/public';
/** The Supabase locator shape: `<BASE>/<bucket>/<path>` of the rule's bucket only */
const pathOfUrl = (url: string, rule: UploadStorageRule): string | null => {
  const prefix = `${BASE}/${rule.bucket}/`;
  return url.startsWith(prefix) ? url.slice(prefix.length) : null;
};

/** Admin-written, no scope folder: images, a public file, a private document */
const product = defineEntity({
  name: 'FilesProduct',
  collection: 'files_products',
  fields: {
    name: { name: 'name', label: 'Name', type: 'text', visibility: 'guest' },
    cover: { name: 'cover', label: 'Cover', type: 'image', visibility: 'guest' },
    pictures: { name: 'pictures', label: 'Pictures', type: 'images', visibility: 'guest' },
    sheet: { name: 'sheet', label: 'Sheet', type: 'file', visibility: 'guest' },
    proof: { name: 'proof', label: 'Proof', type: 'document', visibility: 'admin', options: { fieldSpecific: { private: true } } },
  },
});

/** Owned rows: the owner folder */
const album = defineEntity({
  name: 'FilesAlbum',
  collection: 'files_albums',
  access: { create: 'user', read: 'guest', update: 'user', delete: 'user' },
  ownership: { ownerFields: ['createdById'] },
  fields: { cover: { name: 'cover', label: 'Cover', type: 'image', visibility: 'guest' } },
});

const admin: Caller = { uid: 'a1', role: 'admin', tier: 'free', memberships: [] };
const user: Caller = { uid: 'u1', role: 'user', tier: 'free', memberships: [] };

afterEach(() => vi.restoreAllMocks());

describe('uploadFieldsOf', () => {
  it('the upload fields with their storage rules', () => {
    expect(uploadFieldsOf(product).map(({ name, rule }) => [name, rule.bucket, rule.private])).toEqual([
      ['cover', 'uploads', false],
      ['pictures', 'uploads', false],
      ['sheet', 'uploads', false],
      ['proof', 'private', true],
    ]);
  });
});

describe('removableRowFiles', () => {
  it('every stored file of the row: image URL, Picture full and thumb, public file URL, private path', () => {
    const row = {
      id: 'p1',
      name: 'A',
      cover: `${BASE}/uploads/files_products/cover.webp`,
      pictures: [
        { fullUrl: `${BASE}/uploads/files_products/full.webp`, thumbUrl: `${BASE}/uploads/files_products/thumb.webp` },
        `${BASE}/uploads/files_products/legacy.webp`,
      ],
      sheet: { url: `${BASE}/uploads/files_products/sheet.pdf`, filename: 'sheet.pdf', size: 1 },
      proof: { private: true, path: 'files_products/proofs/p.pdf', filename: 'p.pdf', size: 1 },
    };
    expect(removableRowFiles(product, [row], admin, pathOfUrl)).toEqual([
      { bucket: 'uploads', path: 'files_products/cover.webp' },
      { bucket: 'uploads', path: 'files_products/full.webp' },
      { bucket: 'uploads', path: 'files_products/thumb.webp' },
      { bucket: 'uploads', path: 'files_products/legacy.webp' },
      { bucket: 'uploads', path: 'files_products/sheet.pdf' },
      { bucket: 'private', path: 'files_products/proofs/p.pdf' },
    ]);
  });

  it("never a file outside the entity's collection, another bucket's, or an external URL", () => {
    const row = {
      cover: `${BASE}/uploads/files_albums/u2/cover.webp`,
      pictures: [`${BASE}/other/files_products/a.webp`, 'https://cdn.example.com/a.webp'],
      sheet: null,
      proof: { url: `${BASE}/uploads/files_products/x.pdf` },
    };
    expect(removableRowFiles(product, [row], admin, pathOfUrl)).toEqual([]);
  });

  it("below admin, only the caller's own folder (owner rules)", () => {
    const rows = [
      { cover: `${BASE}/uploads/files_albums/u1/mine.webp` },
      { cover: `${BASE}/uploads/files_albums/u2/theirs.webp` },
    ];
    expect(removableRowFiles(album, rows, user, pathOfUrl)).toEqual([{ bucket: 'uploads', path: 'files_albums/u1/mine.webp' }]);
  });

  it('a caller the entity does not let update removes nothing', () => {
    const row = { cover: `${BASE}/uploads/files_products/cover.webp` };
    expect(removableRowFiles(product, [row], user, pathOfUrl)).toEqual([]);
  });

  it('each file once', () => {
    const url = `${BASE}/uploads/files_products/same.webp`;
    expect(removableRowFiles(product, [{ cover: url }, { cover: url }], admin, pathOfUrl)).toHaveLength(1);
  });
});

describe('removeRowFiles', () => {
  it('one removal per bucket', async () => {
    const remove = vi.fn(async () => undefined);
    await removeRowFiles('files_products', [
      { bucket: 'uploads', path: 'a' },
      { bucket: 'private', path: 'b' },
      { bucket: 'uploads', path: 'c' },
    ], remove);
    expect(remove).toHaveBeenCalledWith('uploads', ['a', 'c']);
    expect(remove).toHaveBeenCalledWith('private', ['b']);
  });

  it('a failed removal is logged, never thrown (the row is already deleted)', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      removeRowFiles('files_products', [{ bucket: 'uploads', path: 'a' }], async () => {
        throw new Error('storage down');
      })
    ).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledOnce();
  });
});

describe('the reference guard: a file a remaining row holds is kept', () => {
  const cover = `${BASE}/uploads/files_products/cover.webp`;
  const picture = { fullUrl: `${BASE}/uploads/files_products/full.webp`, thumbUrl: `${BASE}/uploads/files_products/thumb.webp` };
  const proof = { private: true, path: 'files_products/proofs/p.pdf', filename: 'p.pdf', size: 1 };
  const rows = [
    { id: 'p1', cover, pictures: [picture], proof },
    { id: 'p2', cover, pictures: [], proof: null },
  ];

  it('one query per upload field naming candidate files, with the deleted values (list fields: their elements), each once', async () => {
    const findHolders = vi.fn(async () => [] as unknown[]);
    const files = removableRowFiles(product, rows, admin, pathOfUrl);
    expect(await heldRowFiles(product, rows, files, { pathOfUrl, findHolders })).toEqual(new Set());
    expect(findHolders.mock.calls).toEqual([
      ['cover', false, [cover]],
      ['pictures', true, [picture]],
      ['proof', false, [proof]],
    ]);
  });

  it("the holders' files are kept, the others removed", async () => {
    const remove = vi.fn(async () => undefined);
    const findHolders = vi.fn(async (field: string) => (field === 'proof' ? [proof] : field === 'pictures' ? [[picture, 'x']] : []));
    await removeFilesOfDeletedRows(product, rows, admin, { pathOfUrl, findHolders, remove });
    expect(remove.mock.calls).toEqual([['uploads', ['files_products/cover.webp']]]);
  });

  it('no candidate file: no query', async () => {
    const findHolders = vi.fn(async () => [] as unknown[]);
    await removeFilesOfDeletedRows(product, rows, user, { pathOfUrl, findHolders, remove: vi.fn() });
    expect(findHolders).not.toHaveBeenCalled();
  });

  it('a failed reference query removes nothing and is logged', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const remove = vi.fn(async () => undefined);
    await expect(
      removeFilesOfDeletedRows(product, rows, admin, {
        pathOfUrl,
        findHolders: async () => {
          throw new Error('query refused');
        },
        remove,
      })
    ).resolves.toBeUndefined();
    expect(remove).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledOnce();
  });
});
