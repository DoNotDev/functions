// packages/functions/src/shared/crud/rowFiles.ts

/**
 * @fileoverview The files of hard-deleted rows
 * @description An entity file is keyed by what is known before its row exists
 * (`<collection>/[<tenant>/][<owner>/][<storagePath>/]<file>`, `uploadFolder` of
 * @donotdev/core), not by the row: deleting the row leaves its files. A hard delete of the CRUD
 * service (Supabase `deleteRow` and `crud_bulk` deletes, Firebase delete and bulk deletes)
 * therefore reads the row's upload-field values first, then removes those files once the row is
 * deleted. Only a file of the entity's own collection the caller may remove is removed
 * (`uploadPathRefusal`, op `remove`: the same check as `removeUpload_<bucket>`), so a row whose
 * value names another file (a pasted URL, another tenant's or collection's path) never removes
 * it. A file another row of the collection still holds (the same stored value, e.g. two rows
 * saved with one proof) is kept: after the delete, one query per upload field asks the provider
 * which remaining rows hold the deleted values ({@link FindHolders}). A soft delete (status
 * `deleted`) keeps the files. A removal or a reference query that fails after the row is deleted
 * is logged, never failing the delete (a failed reference query removes nothing): the row is
 * gone, the files are orphans to clean.
 *
 * @version 0.1.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

import { describeEntity, uploadPathRefusal, uploadStorageOf } from '@donotdev/core/server';
import type { AnyEntity, Caller, Entity, UploadStorageRule } from '@donotdev/core/server';

/** One stored file: its bucket and its path there. */
export interface RowFile {
  bucket: string;
  path: string;
}

/**
 * Path within `rule.bucket` of a public file's URL, or null when the URL is not a file of that
 * bucket (an external URL, another bucket). Provider-specific (the URL formats differ).
 */
export type PathOfUrl = (url: string, rule: UploadStorageRule) => string | null;

/** Removes `paths` from `bucket`; throws on failure. */
export type RemoveFiles = (bucket: string, paths: readonly string[]) => Promise<void>;

/**
 * The values of `field` in the rows still stored that hold one of `elements`: the field's
 * value equal to (contains) an element, or for a list field (`many`) an element of its list.
 * Provider-specific (Postgres JSON containment, Firestore `in` / `array-contains-any`); chunks
 * as its query limits need. Runs after the delete, so the deleted rows are not among them.
 */
export type FindHolders = (field: string, many: boolean, elements: readonly unknown[]) => Promise<readonly unknown[]>;

/** What a provider gives the removal of deleted rows' files. */
export interface RowFilesPort {
  pathOfUrl: PathOfUrl;
  findHolders: FindHolders;
  remove: RemoveFiles;
}

/** Upload field types holding a list (`many`). */
const LIST_TYPES: readonly string[] = ['images', 'files', 'documents'];

/** An upload field: its name, storage rule, and whether it holds a list. */
export interface UploadField {
  name: string;
  rule: UploadStorageRule;
  many: boolean;
}

/** The upload fields of an entity with their storage rules (`uploadStorageOf`). */
export function uploadFieldsOf(entity: AnyEntity | Entity): UploadField[] {
  return Object.entries(entity.fields).flatMap(([name, field]) => {
    const rule = uploadStorageOf(field, `${entity.name}.${name}`);
    return rule ? [{ name, rule, many: LIST_TYPES.includes(field.type) }] : [];
  });
}

/** Key of a file in a set. */
const fileKey = (file: RowFile): string => `${file.bucket}\u0000${file.path}`;

/** The files a stored upload value names, located in the field's bucket. */
function filesOfValue(field: UploadField, value: unknown, pathOfUrl: PathOfUrl): RowFile[] {
  const { rule } = field;
  return refsOf(value).flatMap((ref) => {
    const path = ref.path !== undefined ? (rule.private ? ref.path : null) : rule.private ? null : pathOfUrl(ref.url!, rule);
    return path === null ? [] : [{ bucket: rule.bucket, path }];
  });
}

/** Stored references of an upload value: public URLs and private paths. */
function refsOf(value: unknown): { url?: string; path?: string }[] {
  if (Array.isArray(value)) return value.flatMap(refsOf);
  if (typeof value === 'string') return value ? [{ url: value }] : [];
  if (typeof value !== 'object' || value === null) return [];
  const asset = value as Record<string, unknown>;
  // Picture (image fields): full image and thumbnail
  if (typeof asset.fullUrl === 'string' || typeof asset.thumbUrl === 'string') {
    return [asset.fullUrl, asset.thumbUrl].filter((url): url is string => typeof url === 'string' && url !== '').map((url) => ({ url }));
  }
  // FileAsset: private `path`, public `url`
  if (asset.private === true && typeof asset.path === 'string') return [{ path: asset.path }];
  if (typeof asset.url === 'string') return [{ url: asset.url }];
  return [];
}

/**
 * The files of stored rows the caller may remove (see the file header): each upload field's
 * values, located in the field's bucket, kept when `uploadPathRefusal` (op `remove`) passes.
 *
 * @param entity - The rows' entity
 * @param rows - The rows as read before the delete (entity field names)
 * @param caller - Who deletes
 * @param pathOfUrl - The provider's URL → path in a bucket
 * @returns The files, each once
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export function removableRowFiles(
  entity: AnyEntity | Entity,
  rows: readonly Record<string, unknown>[],
  caller: Caller,
  pathOfUrl: PathOfUrl
): RowFile[] {
  const fields = uploadFieldsOf(entity);
  if (fields.length === 0 || rows.length === 0) return [];
  const descriptor = describeEntity(entity);
  const files = new Map<string, RowFile>();
  for (const row of rows) {
    for (const field of fields) {
      for (const file of filesOfValue(field, row[field.name], pathOfUrl)) {
        if (uploadPathRefusal(descriptor, { op: 'remove', caller, path: file.path, fields: [field.name] }) !== null) continue;
        files.set(fileKey(file), file);
      }
    }
  }
  return [...files.values()];
}

/**
 * Keys of the `files` the rows still stored hold: per upload field, the deleted rows' values
 * (list fields: their elements) naming one of the files are asked of the provider
 * ({@link FindHolders}, one query per field), and the files the holders' values name are kept.
 *
 * @param entity - The rows' entity
 * @param rows - The deleted rows, as read before the delete
 * @param files - The candidate files ({@link removableRowFiles})
 * @param port - The provider's locator and reference query
 * @returns The keys (`bucket` NUL `path`) of the files still held
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export async function heldRowFiles(
  entity: AnyEntity | Entity,
  rows: readonly Record<string, unknown>[],
  files: readonly RowFile[],
  port: Pick<RowFilesPort, 'pathOfUrl' | 'findHolders'>
): Promise<Set<string>> {
  const candidates = new Set(files.map(fileKey));
  const held = new Set<string>();
  for (const field of uploadFieldsOf(entity)) {
    const elements = new Map<string, unknown>();
    for (const row of rows) {
      const value = row[field.name];
      const items = field.many ? (Array.isArray(value) ? value : []) : value == null ? [] : [value];
      for (const item of items) {
        if (filesOfValue(field, item, port.pathOfUrl).some((file) => candidates.has(fileKey(file)))) {
          elements.set(JSON.stringify(item), item);
        }
      }
    }
    if (elements.size === 0) continue;
    for (const value of await port.findHolders(field.name, field.many, [...elements.values()])) {
      for (const file of filesOfValue(field, value, port.pathOfUrl)) held.add(fileKey(file));
    }
  }
  return held;
}

/**
 * Removes the files of deleted rows (see the file header): the files the caller may remove
 * ({@link removableRowFiles}) that no remaining row holds ({@link heldRowFiles}). Call it after
 * the delete. Never throws: a failed reference query removes nothing, a failed removal is
 * logged.
 *
 * @param entity - The rows' entity
 * @param rows - The deleted rows, as read before the delete
 * @param caller - Who deleted them
 * @param port - The provider's locator, reference query and removal
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export async function removeFilesOfDeletedRows(
  entity: AnyEntity | Entity,
  rows: readonly Record<string, unknown>[],
  caller: Caller,
  port: RowFilesPort
): Promise<void> {
  const files = removableRowFiles(entity, rows, caller, port.pathOfUrl);
  if (files.length === 0) return;
  let held: Set<string>;
  try {
    held = await heldRowFiles(entity, rows, files, port);
  } catch (error) {
    console.error(`[${entity.collection}] files of deleted rows kept: the reference check failed`, { error });
    return;
  }
  await removeRowFiles(entity.collection, files.filter((file) => !held.has(fileKey(file))), port.remove);
}

/**
 * Removes the files of deleted rows, bucket by bucket; a failure is logged, never thrown (the
 * rows are already deleted).
 *
 * @param collection - The rows' collection (named in the log)
 * @param files - The files ({@link removableRowFiles})
 * @param remove - The provider's removal
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export async function removeRowFiles(collection: string, files: readonly RowFile[], remove: RemoveFiles): Promise<void> {
  const byBucket = new Map<string, string[]>();
  for (const file of files) byBucket.set(file.bucket, [...(byBucket.get(file.bucket) ?? []), file.path]);
  await Promise.all(
    [...byBucket].map(async ([bucket, paths]) => {
      try {
        await remove(bucket, paths);
      } catch (error) {
        console.error(`[${collection}] files of deleted rows not removed from ${bucket}`, { paths, error });
      }
    })
  );
}
