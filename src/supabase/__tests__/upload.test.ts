/**
 * @fileoverview Unit tests of the upload functions (`upload_<bucket>`, `removeUpload_<bucket>`):
 * the path's collection is an entity of the bucket, the file fits a field's storage rule, the
 * caller may store at / remove the path (`uploadPathRefusal`: the entity's rules on the path's
 * scope folders, no row read), then Storage is called as the caller. The request gate
 * (`createSupabaseHandler`) is stubbed: the handlers run with a given context.
 */

import * as v from 'valibot';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../baseFunction.js', () => ({
  createSupabaseHandler:
    (_name: string, schema: v.GenericSchema, handler: (data: unknown, ctx: unknown) => unknown) =>
    (data: unknown, ctx: unknown) =>
      handler(v.parse(schema, data), ctx),
}));

import { defineEntity } from '@donotdev/core/server';
import type { Caller } from '@donotdev/core/server';

import { createSupabaseUploadFunctions } from '../crud/upload.js';

/** Users create, admins update: no scope folder */
const note = defineEntity({
  name: 'UploadNote',
  collection: 'upload_notes',
  access: { create: 'user', update: 'admin' },
  fields: {
    title: { name: 'title', label: 'Title', type: 'text', visibility: 'guest' },
    pictures: { name: 'pictures', label: 'Pictures', type: 'images', visibility: 'guest' },
  },
});

/** Owned rows: users create, the owner updates (an owner folder) */
const album = defineEntity({
  name: 'UploadAlbum',
  collection: 'upload_albums',
  access: { create: 'user', read: 'guest', update: 'user', delete: 'user' },
  ownership: { ownerFields: ['createdById'] },
  fields: { cover: { name: 'cover', label: 'Cover', type: 'image', visibility: 'guest' } },
});

/** Tenant rows: editors of the tenant write (a tenant folder), same bucket as the notes */
const page = defineEntity({
  name: 'UploadPage',
  collection: 'upload_pages',
  scope: { field: 'siteId', provider: 'site' },
  access: { create: { tenantRole: 'editor' }, read: 'guest', update: { tenantRole: 'editor' }, delete: 'admin' },
  fields: { hero: { name: 'hero', label: 'Hero', type: 'image', visibility: 'guest' } },
});

const user: Caller = { uid: 'u1', role: 'user', tier: 'free', memberships: [] };
const other: Caller = { ...user, uid: 'u2' };
const admin: Caller = { ...user, uid: 'a1', role: 'admin' };
const editorS1: Caller = { ...user, memberships: [{ tenantId: 's1', role: 'editor' }] };

/** A caller client: Storage records its calls; no table is read. */
function client() {
  const storage = {
    createSignedUploadUrl: vi.fn(async (path: string) => ({ data: { path, token: 'tok', signedUrl: 'url' }, error: null })),
    remove: vi.fn(async (paths: string[]) => ({ data: paths.map((name) => ({ name })), error: null })),
  };
  const db = { from: vi.fn(), storage: { from: vi.fn(() => storage) } };
  return { db, storage };
}

/** Runs a handler with the caller and its client (the stubbed gate passes data and context). */
function run(name: string, data: unknown, caller: Caller, db: unknown): Promise<unknown> {
  const handler = createSupabaseUploadFunctions([note, album, page])[name] as unknown as (d: unknown, c: unknown) => Promise<unknown>;
  return handler(data, { principal: caller, supabaseCaller: () => db });
}

const upload = (path: string) => ({ path, contentType: 'image/webp', size: 1000 });

describe('upload functions', () => {
  it('one pair per bucket an upload field names', () => {
    expect(Object.keys(createSupabaseUploadFunctions([note])).sort()).toEqual(['removeUpload_uploads', 'upload_uploads']);
  });

  it('signs a create form upload (no row yet) as the caller, reading no table', async () => {
    const { db, storage } = client();
    await expect(run('upload_uploads', upload('upload_notes/a.webp'), user, db)).resolves.toEqual({ path: 'upload_notes/a.webp', token: 'tok' });
    expect(storage.createSignedUploadUrl).toHaveBeenCalledWith('upload_notes/a.webp');
    expect(db.from).not.toHaveBeenCalled();
  });

  it('owner folder: a user stores and removes in their own folder only, an admin in any', async () => {
    const { db, storage } = client();
    await expect(run('upload_uploads', upload('upload_albums/u1/a.webp'), user, db)).resolves.toMatchObject({ token: 'tok' });
    await expect(run('upload_uploads', upload('upload_albums/u1/b.webp'), other, db)).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(run('removeUpload_uploads', { paths: ['upload_albums/u1/a.webp'] }, other, db)).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(run('removeUpload_uploads', { paths: ['upload_albums/u1/a.webp'] }, user, db)).resolves.toEqual({ removed: ['upload_albums/u1/a.webp'] });
    await expect(run('upload_uploads', upload('upload_albums/u1/c.webp'), admin, db)).resolves.toMatchObject({ token: 'tok' });
    expect(storage.remove).toHaveBeenCalledTimes(1);
  });

  it('tenant folder: an editor stores in their tenant only, an admin in any', async () => {
    const { db } = client();
    await expect(run('upload_uploads', upload('upload_pages/s1/h.webp'), editorS1, db)).resolves.toMatchObject({ token: 'tok' });
    await expect(run('upload_uploads', upload('upload_pages/s2/h.webp'), editorS1, db)).rejects.toMatchObject({
      code: 'permission-denied',
      details: expect.objectContaining({ reason: 'scope' }),
    });
    await expect(run('upload_uploads', upload('upload_pages/s1/h.webp'), user, db)).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(run('upload_uploads', upload('upload_pages/s2/h.webp'), admin, db)).resolves.toMatchObject({ token: 'tok' });
  });

  it('refuses an invalid path, another collection, a type or size the field does not store', async () => {
    const { db, storage } = client();
    for (const path of ['upload_pages/h.webp', 'upload_notes/../x/a.webp', 'upload_albums/a.webp']) {
      await expect(run('upload_uploads', upload(path), admin, db)).rejects.toMatchObject({ code: 'invalid-argument' });
    }
    await expect(run('upload_uploads', upload('other/a.webp'), admin, db)).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(run('upload_uploads', { ...upload('upload_notes/a.webp'), contentType: 'application/pdf' }, admin, db)).rejects.toMatchObject({
      code: 'invalid-argument',
      details: expect.objectContaining({ reason: 'type' }),
    });
    await expect(run('upload_uploads', { ...upload('upload_notes/a.webp'), size: 50_000_000 }, admin, db)).rejects.toMatchObject({
      details: expect.objectContaining({ reason: 'size' }),
    });
    expect(storage.createSignedUploadUrl).not.toHaveBeenCalled();
  });

  it('removes files the caller may update, as the caller (the update rules: admin for notes)', async () => {
    const { db, storage } = client();
    await expect(run('removeUpload_uploads', { paths: ['upload_notes/a.webp'] }, admin, db)).resolves.toEqual({ removed: ['upload_notes/a.webp'] });
    expect(storage.remove).toHaveBeenCalledWith(['upload_notes/a.webp']);
    const refused = client();
    await expect(run('removeUpload_uploads', { paths: ['upload_notes/a.webp'] }, user, refused.db)).rejects.toMatchObject({
      code: 'permission-denied',
    });
    expect(refused.storage.remove).not.toHaveBeenCalled();
  });
});
