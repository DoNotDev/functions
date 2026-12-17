// packages/functions/src/supabase/crud/upload.ts

/**
 * @fileoverview The Supabase upload functions of the entities' buckets, as their caller
 * @description Uploads and deletes of entity files go through the CRUD service, as every write
 * (the database refuses a direct client write on `storage.objects`). An entity file's path is
 * `<collection>/[<tenant>/][<owner>/][<storagePath>/]<file>` (`describeEntity(entity).access.files`),
 * every segment known before the row is inserted: a create form uploads before its row exists,
 * and the row keeps its database-generated id. Per bucket an upload field of an entity names
 * (`uploadStorageOf`):
 * - `upload_<bucket>` `{ path, contentType, size }` → `{ path, token }`: the path's collection
 *   is an entity of the bucket; the file fits one of its fields' storage rules (type and size);
 *   the caller may store it there (`uploadPathRefusal` of @donotdev/core: the tenant folder one
 *   of theirs, the entity's create or update rules in the path's folders, a field they write);
 *   then the upload is signed as the caller (`createSignedUploadUrl` with its client: the
 *   bucket's storage policies, the same rules translated, decide too). The bytes go straight
 *   to Storage with the token (`uploadToSignedUrl`), never through here.
 * - `removeUpload_<bucket>` `{ paths }` → `{ removed }`: each path is one the caller may
 *   remove (`uploadPathRefusal`, the update rules); the files are removed as the caller.
 * No row is read. A read-only view entity has no uploads (its fields name no bucket here).
 *
 * @version 0.2.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import {
  describeEntity,
  DoNotDevError,
  ERROR_CODES,
  uploadPathRefusal,
} from '@donotdev/core/server';
import type { AnyEntity, Caller, UploadPathOperation, UploadStorageRule } from '@donotdev/core/server';

import { uploadFieldsOf } from '../../shared/crud/rowFiles.js';
import { createSupabaseHandler } from '../baseFunction.js';
import { DEFAULT_RATE_LIMITS } from '../utils/rateLimiter.js';
import { actorOf } from './handler.js';
import type { CrudFunctionOptions } from './handler.js';

/** Most files one `removeUpload_` call removes. */
const REMOVE_MAX = 100;

/** Request of `upload_<bucket>`. */
export interface UploadRequest {
  /** `<collection>/[<tenant>/][<owner>/][<storagePath>/]<file>` (`uploadFolder` of @donotdev/core, then the file name) */
  path: string;
  /** The file's MIME type */
  contentType: string;
  /** The file's size, bytes */
  size: number;
}

/** Reply of `upload_<bucket>`: the signed path and its upload token (`uploadToSignedUrl`). */
export interface SignedUpload {
  path: string;
  token: string;
}

/** Request of `removeUpload_<bucket>`. */
export interface RemoveUploadRequest {
  paths: string[];
}

const uploadRequestSchema = v.object({
  path: v.pipe(v.string(), v.maxLength(1024)),
  contentType: v.pipe(v.string(), v.minLength(1), v.maxLength(255)),
  size: v.pipe(v.number(), v.integer(), v.minValue(1)),
});

const removeUploadRequestSchema = v.object({
  paths: v.pipe(v.array(v.pipe(v.string(), v.maxLength(1024))), v.minLength(1), v.maxLength(REMOVE_MAX)),
});

/** An entity of a bucket and its upload fields there, with their storage rules. */
interface BucketEntity {
  entity: AnyEntity;
  fields: readonly { name: string; rule: UploadStorageRule }[];
}

/** The entities of each bucket their upload fields name (by collection), with those fields. */
function bucketsOf(entities: readonly AnyEntity[]): Map<string, Map<string, BucketEntity>> {
  const buckets = new Map<string, Map<string, BucketEntity>>();
  for (const entity of entities) {
    if (entity.view !== undefined) continue;
    for (const { name, rule } of uploadFieldsOf(entity)) {
      let byCollection = buckets.get(rule.bucket);
      if (!byCollection) {
        byCollection = new Map();
        buckets.set(rule.bucket, byCollection);
      }
      const known = byCollection.get(entity.collection);
      byCollection.set(entity.collection, { entity, fields: [...(known?.fields ?? []), { name, rule }] });
    }
  }
  return buckets;
}

/** `/storage/v1/object/{public|sign|authenticated}/<bucket>/<path>` of a Supabase Storage URL. */
const STORAGE_OBJECT_URL = /\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/]+)\/(.+)$/;

/**
 * Path within `rule.bucket` of a Supabase Storage file URL, or null when the URL is not one of
 * that bucket's files (an external URL, another bucket). Read by the hard delete
 * (`removeDeletedRowFiles`) to find a row's public files.
 *
 * @param url - A stored file URL (`getPublicUrl`)
 * @param rule - The field's storage rule (its bucket)
 * @returns The path, or null
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export function storagePathOfUrl(url: string, rule: UploadStorageRule): string | null {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return null;
  }
  const match = pathname.match(STORAGE_OBJECT_URL);
  if (!match?.[1] || !match[2]) return null;
  try {
    return decodeURIComponent(match[1]) === rule.bucket ? decodeURIComponent(match[2]) : null;
  } catch {
    return null;
  }
}

/** A refused request, naming why. */
function refused(message: string, details: Record<string, unknown>): DoNotDevError {
  return new DoNotDevError(message, ERROR_CODES.PERMISSION_DENIED, { details });
}

/** Whether a MIME type is one of a rule's (`type/*` a family), any when the rule has none. */
function typeFits(rule: UploadStorageRule, contentType: string): boolean {
  if (rule.mimeTypes === null) return true;
  const type = contentType.toLowerCase();
  return rule.mimeTypes.some((allowed) =>
    allowed.endsWith('/*') ? type.startsWith(allowed.slice(0, -1)) : type === allowed
  );
}

/** The entity of the bucket a path's first folder (its collection) names, else refused. */
function entityOfPath(bucket: string, byCollection: ReadonlyMap<string, BucketEntity>, path: string): BucketEntity {
  const collection = path.split('/', 1)[0] ?? '';
  const entity = byCollection.get(collection);
  if (!entity) throw refused(`No upload field of '${collection}' stores files in ${bucket}`, { bucket, path });
  return entity;
}

/**
 * Refuses a path the caller may not store at or remove (`uploadPathRefusal` of
 * @donotdev/core: an invalid path, `invalid-argument`; else `permission-denied`). The storage
 * policies of the bucket decide again when the caller acts.
 *
 * @param fields - The entity's fields the file may belong to
 */
function assertPathWritable(
  bucket: string,
  entity: BucketEntity,
  op: UploadPathOperation,
  caller: Caller,
  path: string,
  fields: readonly string[]
): void {
  const refusal = uploadPathRefusal(describeEntity(entity.entity), { op, caller, path, fields });
  if (refusal?.reason === 'path') {
    throw new DoNotDevError(refusal.message, ERROR_CODES.INVALID_ARGUMENT, { details: { bucket, path, rule: refusal.rule } });
  }
  if (refusal) throw refused(refusal.message, { bucket, path, reason: refusal.reason, rule: refusal.rule });
}

/**
 * Creates the upload functions of the buckets the entities' upload fields name:
 * `upload_<bucket>` and `removeUpload_<bucket>` (see the file header). Registered with the CRUD
 * functions (`createSupabaseCrudFunctions`).
 *
 * @param entities - The app's entities
 * @param options - The app's security context
 * @returns The handlers, by function name
 * @throws {Error} At creation, an upload field with an invalid storage option (`uploadStorageOf`)
 *
 * @version 0.2.0
 * @since 0.6.0
 */
export function createSupabaseUploadFunctions(
  entities: readonly AnyEntity[],
  options: CrudFunctionOptions = {}
): Record<string, (req: Request) => Promise<Response>> {
  const handlers: Record<string, (req: Request) => Promise<Response>> = {};
  const limit = DEFAULT_RATE_LIMITS.create;
  if (!limit) throw new Error('No default rate limit for create');
  const gate = { guests: { rateLimit: limit }, rateLimit: limit };

  for (const [bucket, byCollection] of bucketsOf(entities)) {
    handlers[`upload_${bucket}`] = createSupabaseHandler(
      `upload_${bucket}`,
      uploadRequestSchema,
      async (data: UploadRequest, ctx): Promise<SignedUpload> => {
        const actor = actorOf(ctx);
        const entity = entityOfPath(bucket, byCollection, data.path);
        const fitting = entity.fields.filter((field) => typeFits(field.rule, data.contentType));
        if (fitting.length === 0) {
          throw new DoNotDevError(`${data.contentType} files are not stored in ${bucket}`, ERROR_CODES.INVALID_ARGUMENT, {
            details: { bucket, path: data.path, reason: 'type' },
          });
        }
        const sized = fitting.filter((field) => data.size <= field.rule.maxBytes);
        if (sized.length === 0) {
          throw new DoNotDevError(`File too large for ${bucket}`, ERROR_CODES.INVALID_ARGUMENT, {
            details: { bucket, path: data.path, reason: 'size', maxBytes: Math.max(...fitting.map((field) => field.rule.maxBytes)) },
          });
        }
        assertPathWritable(bucket, entity, 'upload', actor.caller, data.path, sized.map((field) => field.name));
        const { data: signed, error } = await actor.db.storage.from(bucket).createSignedUploadUrl(data.path);
        if (error || !signed) {
          throw refused(`Upload to ${bucket} refused`, { bucket, path: data.path, reason: 'storage' });
        }
        return { path: signed.path, token: signed.token };
      },
      'guest',
      options.security,
      gate
    );

    handlers[`removeUpload_${bucket}`] = createSupabaseHandler(
      `removeUpload_${bucket}`,
      removeUploadRequestSchema,
      async (data: RemoveUploadRequest, ctx): Promise<{ removed: string[] }> => {
        const actor = actorOf(ctx);
        for (const path of data.paths) {
          const entity = entityOfPath(bucket, byCollection, path);
          assertPathWritable(bucket, entity, 'remove', actor.caller, path, entity.fields.map((field) => field.name));
        }
        const { data: removed, error } = await actor.db.storage.from(bucket).remove(data.paths);
        if (error) throw refused(`Removal from ${bucket} refused`, { bucket, reason: 'storage' });
        return { removed: (removed ?? []).map((object) => object.name) };
      },
      'guest',
      options.security,
      gate
    );
  }
  return handlers;
}
