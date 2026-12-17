// packages/functions/src/shared/ai/capabilities/__tests__/files.test.ts
// File arguments (MCP files extension): aiFile accepts the declared types and sizes and marks
// its JSON Schema (`x-mcp-file`); requestUploads names one path per file under
// `<folder>/<account>/<uuid>.<ext>` and refuses a guest or two files with one id; takeUploads
// takes the state back only for this capability, this caller, these ids, their own folder and
// within the TTL (else request-state-invalid), then checks each stored file's size, type and
// digest (the field comes back as missing, a file stored otherwise is removed) and hands the
// handler the stored files.

import * as v from 'valibot';
import { describe, expect, it, vi } from 'vitest';

import { AI_ERROR, AI_FILE_MARKER, AI_LIMITS, ERROR_CODES } from '@donotdev/core/server';
import type { AIFileRef } from '@donotdev/core/server';

import { httpError } from '../../../errorHandling';
import { aiFile, fileFieldsOf, fileRefsOf, requestUploads, sha256Base64Url, takeUploads } from '../files';
import type { FileCall } from '../files';
import { toCapabilitySchema } from '../schema';
import { createMemoryAIStores } from '../stores';

const RULE = { accept: ['image/jpeg', 'image/png'], maxSize: 1000 } as const;
const FOLDER = 'ai_reports';
const NOW = new Date('2026-12-09T10:00:00Z');
const UUID_PATH = (sub: string, ext: string) =>
  new RegExp(`^${FOLDER}/${sub}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.${ext}$`);

const Input = v.object({
  photo: v.optional(aiFile(RULE)),
  photos: v.optional(v.pipe(v.array(aiFile(RULE)), v.maxLength(2))),
  text: v.optional(v.string()),
});
const fields = fileFieldsOf(toCapabilitySchema(Input));

const bytesOf = (size: number) => new Uint8Array(size).fill(7);
const ref = (id: string, over: Partial<AIFileRef> = {}): AIFileRef => ({
  id,
  name: `${id}.jpg`,
  mimeType: 'image/jpeg',
  size: 10,
  ...over,
});

const invalidState = httpError(ERROR_CODES.INVALID_ARGUMENT, 'Invalid request state', AI_ERROR.REQUEST_STATE);

function setup(over: Partial<FileCall> = {}) {
  const stores = createMemoryAIStores({ now: () => NOW });
  const call: FileCall = {
    capability: 'problem',
    folder: FOLDER,
    fields,
    sub: 'u1',
    input: {},
    files: stores.files,
    now: NOW,
    fail: httpError,
    ...over,
  };
  return { stores, call };
}

const encode = (state: unknown) =>
  btoa(JSON.stringify(state)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const decode = (text: string) => JSON.parse(atob(text.replace(/-/g, '+').replace(/_/g, '/')));

/** The first call: its uploads and state. */
async function first(call: FileCall) {
  const res = await requestUploads(call);
  if (!res || !('uploads' in res)) throw new Error('no upload_required');
  return res;
}

/** The caller's PUTs: each declared file stored as declared (`override` changes one). */
function put(
  stores: ReturnType<typeof setup>['stores'],
  uploaded: Awaited<ReturnType<typeof first>>,
  refs: readonly AIFileRef[],
  override: Record<string, { mimeType?: string; size?: number } | null> = {}
) {
  for (const target of uploaded.uploads) {
    const declared = refs.find((r) => r.id === target.fileId)!;
    const path = target.url.replace('memory://upload/', '');
    const changed = override[declared.id];
    if (changed === null) continue;
    stores.fileRows.set(path, {
      mimeType: changed?.mimeType ?? declared.mimeType,
      bytes: bytesOf(changed?.size ?? declared.size),
    });
  }
}

describe('aiFile', () => {
  const parse = (value: unknown) => v.safeParse(aiFile(RULE), value);

  it('accepts a reference of an accepted type within the size, name and digest optional', () => {
    expect(parse({ id: 'a', mimeType: 'image/png', size: 1000 }).success).toBe(true);
    const digest = { algorithm: 'sha-256', value: 'A'.repeat(43) };
    expect(parse({ id: 'a', name: ' pic.png ', mimeType: 'image/png', size: 0, digest })).toMatchObject({
      success: true,
      output: { name: 'pic.png' },
    });
  });

  it('refuses another type, a larger or non-integer size, an empty id, a malformed digest', () => {
    expect(parse({ id: 'a', mimeType: 'image/gif', size: 1 }).success).toBe(false);
    expect(parse({ id: 'a', mimeType: 'image/png', size: 1001 }).success).toBe(false);
    expect(parse({ id: 'a', mimeType: 'image/png', size: 1.5 }).success).toBe(false);
    expect(parse({ id: 'a', mimeType: 'image/png', size: -1 }).success).toBe(false);
    expect(parse({ id: '', mimeType: 'image/png', size: 1 }).success).toBe(false);
    // a new line in a name would forge a line of the report mail
    expect(parse({ id: 'a', name: 'pic\n.png', mimeType: 'image/png', size: 1 }).success).toBe(false);
    expect(parse({ id: 'a', mimeType: 'image/png', size: 1, digest: { algorithm: 'sha-256', value: 'short' } }).success).toBe(false);
    expect(parse({ id: 'a', mimeType: 'image/png', size: 1, digest: { algorithm: 'md5', value: 'A'.repeat(43) } }).success).toBe(false);
  });

  it('marks its JSON Schema with x-mcp-file, on the file or on the array items', () => {
    const json = toCapabilitySchema(Input) as { properties: Record<string, Record<string, unknown>> };
    expect(json.properties.photo![AI_FILE_MARKER]).toEqual({ accept: [...RULE.accept], maxSize: RULE.maxSize });
    expect((json.properties.photos!.items as Record<string, unknown>)[AI_FILE_MARKER]).toEqual({
      accept: [...RULE.accept],
      maxSize: RULE.maxSize,
    });
    expect(json.properties.text![AI_FILE_MARKER]).toBeUndefined();
  });

  it('fileFieldsOf: a file field (1) and an array of files (its maxItems, else FILES_MAX), no other field', () => {
    expect(Object.keys(fields)).toEqual(['photo', 'photos']);
    expect(fields.photo).toEqual({ rule: { accept: [...RULE.accept], maxSize: RULE.maxSize }, max: 1, multiple: false });
    expect(fields.photos).toMatchObject({ max: 2, multiple: true });
    const open = fileFieldsOf(toCapabilitySchema(v.object({ list: v.array(aiFile(RULE)) })));
    expect(open.list).toMatchObject({ max: AI_LIMITS.FILES_MAX, multiple: true });
  });
});

describe('fileRefsOf', () => {
  it('the references of an input with their field, in field order; none for absent, null or empty', () => {
    expect(fileRefsOf(fields, { photos: [ref('b')], photo: ref('a'), text: 'x' })).toEqual([
      { field: 'photo', ref: ref('a') },
      { field: 'photos', ref: ref('b') },
    ]);
    expect(fileRefsOf(fields, { photo: null, photos: [] })).toEqual([]);
    expect(fileRefsOf(fields, {})).toEqual([]);
  });
});

describe('sha256Base64Url', () => {
  it('is the SHA-256 in base64url without padding', async () => {
    expect(await sha256Base64Url(new Uint8Array())).toBe('47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU');
  });
});

describe('requestUploads', () => {
  it('a call without file goes on (null)', async () => {
    expect(await requestUploads(setup({ input: { text: 'x' } }).call)).toBeNull();
    expect(await requestUploads(setup({ input: { photos: [], photo: null } }).call)).toBeNull();
  });

  it('a guest is refused', async () => {
    const { call } = setup({ sub: null, input: { photo: ref('a') } });
    expect(await requestUploads(call)).toEqual(httpError(ERROR_CODES.PERMISSION_DENIED, 'Sign in to send files'));
  });

  it('two files with one id are refused, across fields too', async () => {
    const refused = httpError(ERROR_CODES.INVALID_ARGUMENT, 'Two files have the same id');
    expect(await requestUploads(setup({ input: { photos: [ref('a'), ref('a')] } }).call)).toEqual(refused);
    expect(await requestUploads(setup({ input: { photo: ref('a'), photos: [ref('a')] } }).call)).toEqual(refused);
  });

  it('more than FILES_MAX files in one call (all fields together) are refused', async () => {
    const many = Array.from({ length: AI_LIMITS.FILES_MAX + 1 }, (_, i) => ref(`f${i}`));
    const tooMany = httpError(ERROR_CODES.INVALID_ARGUMENT, 'Too many files');
    expect(await requestUploads(setup({ input: { photo: many[0], photos: many.slice(1) } }).call)).toEqual(tooMany);
    expect(await requestUploads(setup({ input: { photo: many[0], photos: many.slice(1, AI_LIMITS.FILES_MAX) } }).call)).toHaveProperty('uploads');
  });

  it('names each file a path <folder>/<account>/<uuid>.<ext> (jpeg: jpg) and signs that path only', async () => {
    const { call } = setup({ input: { photo: ref('a'), photos: [ref('b', { mimeType: 'image/png' }), ref('c')] } });
    const res = await first(call);
    expect(res.uploads.map((u) => u.fileId)).toEqual(['a', 'b', 'c']);
    const paths = res.uploads.map((u) => u.url.replace('memory://upload/', ''));
    expect(paths[0]).toMatch(UUID_PATH('u1', 'jpg'));
    expect(paths[1]).toMatch(UUID_PATH('u1', 'png'));
    expect(paths[2]).toMatch(UUID_PATH('u1', 'jpg'));
    expect(new Set(paths).size).toBe(3);
    expect(res.uploads[1]).toMatchObject({ headers: { 'Content-Type': 'image/png' }, credentials: 'omit' });
    // the state names this capability, the caller, the instant and each file's path by id
    expect(decode(res.requestState)).toEqual({
      c: 'problem',
      s: 'u1',
      t: NOW.getTime(),
      f: { a: paths[0], b: paths[1], c: paths[2] },
    });
  });
});

describe('takeUploads', () => {
  const { name: _noName, ...unnamed } = ref('b', { size: 20 });
  const input = { text: 'hi', photo: ref('a', { size: 10 }), photos: [unnamed] };

  async function uploaded(over: Partial<FileCall> = {}) {
    const s = setup({ input, ...over });
    const res = await first(s.call);
    put(s.stores, res, [input.photo, ...input.photos]);
    return { ...s, res };
  }

  it('round trip: the handler gets each file as stored, the rest of the input untouched', async () => {
    const { call, res } = await uploaded();
    const taken = await takeUploads(call, res.requestState);
    const path = (id: string) => res.uploads.find((u) => u.fileId === id)!.url.replace('memory://upload/', '');
    expect(taken).toEqual({
      input: {
        text: 'hi',
        photo: {
          private: true,
          path: path('a'),
          filename: 'a.jpg',
          size: 10,
          mimeType: 'image/jpeg',
          uploadedAt: NOW.toISOString(),
        },
        // no name: the id
        photos: [{ private: true, path: path('b'), filename: 'b', size: 20, mimeType: 'image/jpeg', uploadedAt: NOW.toISOString() }],
      },
    });
  });

  it('a guest, or two files with one id, are refused', async () => {
    const { call, res } = await uploaded();
    expect(await takeUploads({ ...call, sub: null }, res.requestState)).toEqual(
      httpError(ERROR_CODES.PERMISSION_DENIED, 'Sign in to send files')
    );
    const twice = { ...call, input: { photos: [ref('a'), ref('a')] } };
    expect(await takeUploads(twice, res.requestState)).toEqual(httpError(ERROR_CODES.INVALID_ARGUMENT, 'Two files have the same id'));
  });

  it('a state of another capability, another caller or an unknown or garbled one is request-state-invalid', async () => {
    const { call, res } = await uploaded();
    expect(await takeUploads({ ...call, capability: 'bug' }, res.requestState)).toEqual(invalidState);
    expect(await takeUploads({ ...call, sub: 'u2' }, res.requestState)).toEqual(invalidState);
    for (const garbled of ['not base64 !!', encode('text'), encode({ c: 'problem' }), encode(null), '']) {
      expect(await takeUploads(call, garbled), garbled).toEqual(invalidState);
    }
  });

  it('a state older than the TTL (or from the future) is request-state-invalid; at the TTL it still holds', async () => {
    const { call, res } = await uploaded();
    const at = (ms: number) => ({ ...call, now: new Date(NOW.getTime() + ms) });
    expect(await takeUploads(at(AI_LIMITS.UPLOAD_TTL_MS), res.requestState)).toHaveProperty('input');
    expect(await takeUploads(at(AI_LIMITS.UPLOAD_TTL_MS + 1), res.requestState)).toEqual(invalidState);
    expect(await takeUploads(at(-1), res.requestState)).toEqual(invalidState);
  });

  it("a state naming another account's path, a path outside the uuid shape, another id set or count is refused", async () => {
    const { call, res } = await uploaded();
    const real = decode(res.requestState) as { c: string; s: string; t: number; f: Record<string, string> };
    const forge = (f: Record<string, string>) => encode({ ...real, f });
    const uuid = real.f.a!.split('/').pop()!;
    // a path in another caller's folder, though the state names this caller
    expect(await takeUploads(call, forge({ ...real.f, a: `${FOLDER}/u2/${uuid}` }))).toEqual(invalidState);
    // another folder
    expect(await takeUploads(call, forge({ ...real.f, a: `other/u1/${uuid}` }))).toEqual(invalidState);
    // a name that is no generated one (traversal, a file the caller did not upload here)
    expect(await takeUploads(call, forge({ ...real.f, a: `${FOLDER}/u1/../u2/${uuid}` }))).toEqual(invalidState);
    expect(await takeUploads(call, forge({ ...real.f, a: `${FOLDER}/u1/secret.jpg` }))).toEqual(invalidState);
    // an id the state does not name
    expect(await takeUploads({ ...call, input: { photo: ref('zzz') } }, res.requestState)).toEqual(invalidState);
    // fewer files in the call than in the state, more files in the call than in the state
    expect(await takeUploads({ ...call, input: { photo: input.photo } }, res.requestState)).toEqual(invalidState);
    expect(await takeUploads({ ...call, input: { ...input, photos: [...input.photos, ref('c')] } }, res.requestState)).toEqual(invalidState);
  });

  it('a file never uploaded, or stored with another size or type, makes its field missing', async () => {
    const s = setup({ input });
    const res = await first(s.call);
    const refs = [input.photo, ...input.photos];
    put(s.stores, res, refs, { a: null });
    expect(await takeUploads(s.call, res.requestState)).toEqual({ missing: ['photo'] });
    put(s.stores, res, refs, { a: { size: 11 } });
    expect(await takeUploads(s.call, res.requestState)).toEqual({ missing: ['photo'] });
    put(s.stores, res, refs, { a: { mimeType: 'image/png' } });
    expect(await takeUploads(s.call, res.requestState)).toEqual({ missing: ['photo'] });
    put(s.stores, res, refs, {});
    expect(await takeUploads(s.call, res.requestState)).toHaveProperty('input');
  });

  it('a file stored but not as declared is removed; one never uploaded leaves nothing to remove', async () => {
    const many = { photo: ref('a'), photos: [ref('b')] };
    const s = setup({ input: many });
    const res = await first(s.call);
    put(s.stores, res, [many.photo, ...many.photos], { a: { size: 11 }, b: null });
    const pathA = res.uploads.find((u) => u.fileId === 'a')!.url.replace('memory://upload/', '');
    const remove = vi.spyOn(s.stores.files, 'remove');
    expect(await takeUploads(s.call, res.requestState)).toEqual({ missing: ['photo', 'photos'] });
    expect(remove).toHaveBeenCalledWith([pathA]);
    expect(s.stores.fileRows.size).toBe(0);
  });

  it('a file id may be any text (the state is UTF-8)', async () => {
    const odd = { photo: ref('é📷 日本', { size: 3 }) };
    const s = setup({ input: odd });
    const res = await first(s.call);
    put(s.stores, res, [odd.photo]);
    expect(await takeUploads(s.call, res.requestState)).toMatchObject({ input: { photo: { filename: 'é📷 日本.jpg' } } });
  });

  it('each field with a bad file comes back once', async () => {
    const many = { photos: [ref('a'), ref('b')], photo: ref('c') };
    const s = setup({ input: many });
    const res = await first(s.call);
    put(s.stores, res, [...many.photos, many.photo], { a: null, b: null, c: null });
    expect(await takeUploads(s.call, res.requestState)).toEqual({ missing: ['photo', 'photos'] });
  });

  it('the digest is checked when the call sent one, not computed otherwise', async () => {
    const withDigest = { photo: ref('a', { size: 4, digest: { algorithm: 'sha-256' as const, value: await sha256Base64Url(bytesOf(4)) } }) };
    const s = setup({ input: withDigest });
    const res = await first(s.call);
    put(s.stores, res, [withDigest.photo]);
    expect(await takeUploads(s.call, res.requestState)).toHaveProperty('input');

    // same size and type, other bytes
    const path = res.uploads[0]!.url.replace('memory://upload/', '');
    s.stores.fileRows.set(path, { mimeType: 'image/jpeg', bytes: new Uint8Array(4).fill(9) });
    expect(await takeUploads(s.call, res.requestState)).toEqual({ missing: ['photo'] });

    // no digest sent: the store's hash is never asked
    const plain = setup({ input: { photo: ref('a', { size: 4 }) } });
    const sha256 = vi.spyOn(plain.stores.files, 'sha256');
    const sent = await first(plain.call);
    put(plain.stores, sent, [ref('a', { size: 4 })]);
    expect(await takeUploads(plain.call, sent.requestState)).toHaveProperty('input');
    expect(sha256).not.toHaveBeenCalled();
  });
});
