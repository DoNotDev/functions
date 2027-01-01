/**
 * @fileoverview File arguments of a capability: the MCP files extension on every channel
 * @description A capability takes files with {@link aiFile} in its input (one file, or an array
 * of them) and names the storage folder they go to (`CapabilityDefinition.files`: the collection
 * whose entity's private files field holds them, so its generated storage rules decide who
 * reads them). Every channel speaks the same protocol (`io.modelcontextprotocol/files`, MCP
 * revision 2026-07-28): the chat's store, an API client, an MCP agent.
 * 1. The call sends each file's metadata (`AIFileRef`: id, name, type, size, digest), never its
 *    bytes; the input is validated as any call (types and sizes from the field's rule).
 * 2. A call with files and no `requestState` gets `upload_required` ({@link requestUploads}):
 *    the server names each path (`<folder>/<account>/<uuid>.<ext>` in the private bucket), signs
 *    an upload of that path only (`FileStore.signUpload`) and returns the targets with a
 *    `requestState` naming them. Signed-in callers only: a file belongs to an account. Nothing
 *    else runs: no handler, no key taken, no turn logged.
 * 3. The caller PUTs the bytes, then sends the same call with the `requestState`
 *    ({@link takeUploads}): the state must name this capability, this caller, these files' ids,
 *    paths in the caller's own folder, within `AI_LIMITS.UPLOAD_TTL_MS` (else `AI_ERROR.REQUEST_STATE`);
 *    each file must be stored with the size and type the call declared, and its SHA-256 when it
 *    sent one (else an issue on the field: the chat reopens the step; a file stored otherwise is
 *    removed). At most `AI_LIMITS.FILES_MAX` files a call, all fields together. The state is plain: it
 *    grants nothing, every path it names is checked to be the caller's own and to hold what was
 *    declared, so a forged one reaches only the caller's own files.
 * 4. The handler gets each file as stored (`PrivateFileAsset`: {@link CapabilityInput}), so an
 *    approval task keeps the stored files too.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { AI_ERROR, AI_FILE_MARKER, AI_LIMITS, aiFileField, ERROR_CODES } from '@donotdev/core/server';
import type {
  AIFileField,
  AIFileRef,
  AIFileRule,
  AIUploadTarget,
  CapabilityResult,
  ErrorCode,
  JsonSchema,
  PrivateFileAsset,
} from '@donotdev/core/server';

import type { FileStore } from './stores.js';
import type { HttpError } from '../../errorHandling.js';

/**
 * A file argument: the file's metadata as a call sends it ({@link AIFileRef}), its type among
 * `rule.accept` and its size at most `rule.maxSize`, marked for MCP clients (`x-mcp-file`). Use it
 * as a field (`photo: aiFile(rule)`) or in an array (`v.pipe(v.array(aiFile(rule)), v.maxLength(3))`),
 * optional or not.
 *
 * @param rule - Accepted MIME types, the largest file in bytes
 * @returns The field's schema
 */
export function aiFile(rule: AIFileRule) {
  return v.pipe(
    v.object({
      id: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
      name: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(255), v.regex(/^\P{Cc}+$/u))),
      mimeType: v.picklist(rule.accept),
      size: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(rule.maxSize)),
      digest: v.optional(
        v.object({ algorithm: v.literal('sha-256'), value: v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{43}$/)) })
      ),
    }),
    v.metadata({ [AI_FILE_MARKER]: { accept: [...rule.accept], maxSize: rule.maxSize } })
  );
}

/** A file argument's value as the handler gets it: the stored file. */
type Stored<V> = V extends AIFileRef ? PrivateFileAsset : V extends readonly AIFileRef[] ? PrivateFileAsset[] : V;

/** A capability's input as its handler gets it: each file argument as the stored file. */
export type CapabilityInput<T> = { [K in keyof T]: Stored<T[K]> };

/**
 * The file fields of an input JSON Schema (top-level properties only: MCP reads the marker there).
 *
 * @param inputJson - The capability's input schema
 * @returns Each file field's rule, by field
 */
export function fileFieldsOf(inputJson: JsonSchema): Readonly<Record<string, AIFileField>> {
  const properties = (inputJson as { properties?: Record<string, unknown> }).properties ?? {};
  const fields: Record<string, AIFileField> = {};
  for (const [name, property] of Object.entries(properties)) {
    const field = aiFileField(property);
    if (field) fields[name] = field;
  }
  return fields;
}

/**
 * The file references of an input, with their field (a presence check on raw arguments too).
 *
 * @param fields - The capability's file fields (`CapabilitySpec.files.fields`)
 * @param input - The call's arguments
 * @returns Each reference and its field, in field order
 */
export function fileRefsOf(
  fields: Readonly<Record<string, AIFileField>>,
  input: Readonly<Record<string, unknown>>
): { field: string; ref: AIFileRef }[] {
  return Object.keys(fields).flatMap((field) => {
    const value = input[field];
    const refs = (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]) as AIFileRef[];
    return refs.map((ref) => ({ field, ref }));
  });
}

/**
 * A task's stored input as its schema reads it: each stored file as the reference it came from,
 * and `restore`, which puts the stored files back into the parsed input.
 *
 * @param fields - The capability's file fields
 * @param input - The stored input ({@link takeUploads})
 * @returns The input to parse, and the way back
 */
export function storedInput(
  fields: Readonly<Record<string, AIFileField>>,
  input: Readonly<Record<string, unknown>>
): { input: Record<string, unknown>; restore: (parsed: Record<string, unknown>) => Record<string, unknown> } {
  const files = Object.keys(fields).filter((field) => input[field] !== undefined && input[field] !== null);
  const refOf = ({ size, mimeType }: PrivateFileAsset, i: number) => ({ id: `${i}`, size, mimeType });
  const refs = files.map((field) => {
    // why: takeUploads stored it, a file field holds only its assets
    const value = input[field] as PrivateFileAsset | PrivateFileAsset[];
    return [field, Array.isArray(value) ? value.map(refOf) : refOf(value, 0)];
  });
  return {
    input: { ...input, ...Object.fromEntries(refs) },
    restore: (parsed) => ({ ...parsed, ...Object.fromEntries(files.map((field) => [field, input[field]])) }),
  };
}

/** What {@link requestState} names: the capability, the caller, when, each file's path by id. */
const RequestStateSchema = v.object({
  c: v.string(),
  s: v.string(),
  t: v.number(),
  f: v.record(v.string(), v.string()),
});

type RequestState = v.InferOutput<typeof RequestStateSchema>;

/** Bytes as base64url without padding (the extension's `digest`, the request state). */
function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const encodeState = (state: RequestState): string => base64Url(new TextEncoder().encode(JSON.stringify(state)));

function decodeState(text: string): RequestState | null {
  try {
    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    const json: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))));
    const parsed = v.safeParse(RequestStateSchema, json);
    return parsed.success ? parsed.output : null;
  } catch {
    return null;
  }
}

/**
 * The SHA-256 of bytes, base64url without padding (the MCP files extension's `digest`).
 *
 * @param bytes - The bytes
 * @returns The digest
 */
export async function sha256Base64Url(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return base64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

/** File extension of a MIME type (`image/jpeg`: `jpg`, else its subtype's letters and digits). */
function extensionOf(mimeType: string): string {
  if (mimeType === 'image/jpeg') return 'jpg';
  const subtype = (mimeType.split('/')[1] ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 10);
  return subtype || 'bin';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{1,10}$/;

/** One call's files: what a capability with file fields checks before its handler runs. */
export interface FileCall {
  capability: string;
  /** `CapabilityDefinition.files`: the folder its files go to. */
  folder: string;
  fields: Readonly<Record<string, AIFileField>>;
  /** The caller's account; null: a guest, who sends no file. */
  sub: string | null;
  input: Readonly<Record<string, unknown>>;
  files: FileStore;
  now: Date;
  fail: (code: ErrorCode, error: string, reason?: string) => HttpError;
}

/**
 * Refuses what no call may send: files from a guest, more than `AI_LIMITS.FILES_MAX` (the
 * extension's limit, all fields together), two files with one id.
 */
function refused(call: FileCall, refs: readonly { ref: AIFileRef }[]): HttpError | null {
  if (call.sub === null) return call.fail(ERROR_CODES.PERMISSION_DENIED, 'Sign in to send files');
  if (refs.length > AI_LIMITS.FILES_MAX) return call.fail(ERROR_CODES.INVALID_ARGUMENT, 'Too many files');
  if (new Set(refs.map(({ ref }) => ref.id)).size !== refs.length)
    return call.fail(ERROR_CODES.INVALID_ARGUMENT, 'Two files have the same id');
  return null;
}

/**
 * Step 2 (see the file header): the call's upload targets, or null when it sends no file.
 *
 * @param call - The call's files
 * @returns `upload_required`, a refusal, or null (no file: the call goes on)
 */
export async function requestUploads(
  call: FileCall
): Promise<Extract<CapabilityResult, { resultType: 'upload_required' }> | HttpError | null> {
  const refs = fileRefsOf(call.fields, call.input);
  if (refs.length === 0) return null;
  const refusal = refused(call, refs);
  if (refusal) return refusal;
  const sub = call.sub!;
  const named = refs.map(({ ref }) => ({
    ref,
    path: `${call.folder}/${sub}/${crypto.randomUUID()}.${extensionOf(ref.mimeType)}`,
  }));
  const uploads = await Promise.all(
    named.map(
      async ({ ref, path }): Promise<AIUploadTarget> => ({
        fileId: ref.id,
        url: await call.files.signUpload(path),
        headers: { 'Content-Type': ref.mimeType },
        credentials: 'omit',
      })
    )
  );
  const paths = Object.fromEntries(named.map(({ ref, path }) => [ref.id, path]));
  return {
    resultType: 'upload_required',
    uploads,
    requestState: encodeState({ c: call.capability, s: sub, t: call.now.getTime(), f: paths }),
  };
}

/**
 * Step 3 (see the file header): the input with each file as stored, the fields whose files did
 * not arrive as declared, or a refusal of the state. A file stored but not as declared is removed
 * (the caller picks it again: a new upload).
 *
 * @param call - The call's files
 * @param requestState - The call's `requestState`
 * @returns The handler's input, the fields to ask again, or the refusal
 */
export async function takeUploads(
  call: FileCall,
  requestState: string
): Promise<{ input: Record<string, unknown> } | { missing: string[] } | HttpError> {
  const refs = fileRefsOf(call.fields, call.input);
  const refusal = refused(call, refs);
  if (refusal) return refusal;
  const state = decodeState(requestState);
  const own = `${call.folder}/${call.sub}/`;
  const ids = refs.map(({ ref }) => ref.id);
  const valid =
    state !== null &&
    state.c === call.capability &&
    state.s === call.sub &&
    call.now.getTime() - state.t >= 0 &&
    call.now.getTime() - state.t <= AI_LIMITS.UPLOAD_TTL_MS &&
    Object.keys(state.f).length === ids.length &&
    ids.every((id) => {
      const path = state.f[id];
      return path !== undefined && path.startsWith(own) && UUID.test(path.slice(own.length));
    });
  if (!valid) return call.fail(ERROR_CODES.INVALID_ARGUMENT, 'Invalid request state', AI_ERROR.REQUEST_STATE);

  const uploadedAt = new Date(state.t).toISOString();
  const checked = await Promise.all(
    refs.map(async ({ field, ref }) => {
      const path = state.f[ref.id]!;
      const found = await call.files.stat(path);
      const arrived =
        found !== null &&
        found.size === ref.size &&
        found.mimeType === ref.mimeType &&
        (ref.digest === undefined || (await call.files.sha256(path)) === ref.digest.value);
      return { field, ref, path, found: found !== null, arrived };
    })
  );
  const wrong = checked.filter((file) => !file.arrived);
  if (wrong.length > 0) {
    const stray = wrong.filter((file) => file.found).map((file) => file.path);
    if (stray.length > 0) await call.files.remove(stray);
    return { missing: [...new Set(wrong.map((file) => file.field))] };
  }
  const stored = new Map<AIFileRef, PrivateFileAsset>(
    checked.map(({ ref, path }) => [
      ref,
      { private: true, path, filename: ref.name ?? ref.id, size: ref.size, mimeType: ref.mimeType, uploadedAt },
    ])
  );
  const input: Record<string, unknown> = { ...call.input };
  for (const field of Object.keys(call.fields)) {
    const value = input[field];
    if (Array.isArray(value)) input[field] = (value as AIFileRef[]).map((ref) => stored.get(ref)!);
    else if (value !== undefined && value !== null) input[field] = stored.get(value as AIFileRef)!;
  }
  return { input };
}
