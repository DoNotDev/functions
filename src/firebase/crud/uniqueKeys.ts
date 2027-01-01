/**
 * @fileoverview Unique keys of the Firestore writes
 * @description The one unique-key check of create, update and bulk. Firestore has no unique
 * index: string values of a key are stored lowercased and looked up before the write.
 * A soft-deleted document (`REMOVED_STATUS`) never holds a key.
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import type {
  DocumentData,
  Query,
  QueryDocumentSnapshot,
} from 'firebase-admin/firestore';

import { REMOVED_STATUS, statusCan, statusOf } from '@donotdev/core/server';
import type { UniqueKeyDefinition } from '@donotdev/core/server';
import { getFirebaseAdminFirestore } from '@donotdev/firebase/server';

import type { PreparedBulk } from '../../shared/crud/bulkCore.js';
import { uniqueKeyValue } from '../../shared/crud/uniqueKeys.js';
import { DoNotDevError } from '../../shared/utils.js';

/**
 * The unique keys an entity's write schema carries.
 *
 * @param schema - The create or update schema (`createSchemas(entity)`)
 * @returns Its unique keys, none for a schema without metadata
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export function uniqueKeysOf(schema: object): UniqueKeyDefinition[] {
  const { metadata } = schema as {
    metadata?: { uniqueKeys?: UniqueKeyDefinition[] };
  };
  return metadata?.uniqueKeys ?? [];
}

/** The document other than `ignoredIds` holding the key's values, soft-deleted ones aside. */
async function holderOf(
  collection: string,
  fields: readonly string[],
  values: Record<string, unknown>,
  ignoredIds: ReadonlySet<string>
): Promise<QueryDocumentSnapshot | undefined> {
  let query: Query<DocumentData> = getFirebaseAdminFirestore().collection(collection);
  for (const field of fields) query = query.where(field, '==', uniqueKeyValue(values[field]));
  const { docs } = await query.get();
  return docs.find((doc) => !ignoredIds.has(doc.id) && doc.get('status') !== REMOVED_STATUS);
}

const duplicate = ({ fields, errorMessage }: UniqueKeyDefinition, existingId: string): DoNotDevError =>
  new DoNotDevError(errorMessage || `Duplicate ${fields.join(' + ')}`, 'already-exists', {
    details: { fields, existingId },
  });

/** Whether a row holds the key: a key with an empty field is not held, nor a `skipForDrafts` one by a draft. */
const holdsKey = (key: UniqueKeyDefinition, values: Record<string, unknown>, isDraft: boolean): boolean =>
  !(isDraft && key.skipForDrafts === true) &&
  key.fields.every((field) => values[field] != null && values[field] !== '');

/**
 * Checks the unique keys of a row about to be written. A key with an empty field is not
 * checked, nor one with `skipForDrafts` on a draft; an update checks the keys its patch
 * touches, against the other documents.
 *
 * @param collection - The Firestore collection name
 * @param uniqueKeys - The entity's unique keys
 * @param values - The row's values (update: the stored row with the patch)
 * @param write - Whether the row is a draft; `update`: the document's id and the sent fields
 * @returns On create, the document holding a `findOrCreate` key; else undefined
 * @throws {DoNotDevError} `already-exists` (`details { fields, existingId }`) when another document holds a key
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export async function findUniqueKeyMatch(
  collection: string,
  uniqueKeys: UniqueKeyDefinition[],
  values: Record<string, unknown>,
  write: {
    isDraft: boolean;
    update?: { id: string; patch: Record<string, unknown> };
  }
): Promise<QueryDocumentSnapshot | undefined> {
  const { isDraft, update } = write;
  const ignoredIds = new Set(update ? [update.id] : []);

  for (const key of uniqueKeys) {
    if (update && !key.fields.some((field) => field in update.patch)) continue;
    if (!holdsKey(key, values, isDraft)) continue;
    const match = await holderOf(collection, key.fields, values, ignoredIds);
    if (!match) continue;
    if (key.findOrCreate && !update) return match;
    throw duplicate(key, match.id);
  }
  return undefined;
}

/**
 * Checks the unique keys of a bulk about to be written, by the rules of
 * {@link findUniqueKeyMatch}: each inserted row, and each updated row whose patch touches a key,
 * against the documents the bulk leaves as they are and against the bulk's other rows as they
 * will be stored. A `findOrCreate` key refuses too: a bulk creates its rows or nothing.
 *
 * @param collection - The Firestore collection name
 * @param uniqueKeys - The entity's unique keys
 * @param bulk - The prepared bulk
 * @param stored - The stored rows of the updated ids
 * @throws {DoNotDevError} `already-exists` (`details { fields, existingId }`)
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export async function assertBulkUniqueKeys(
  collection: string,
  uniqueKeys: UniqueKeyDefinition[],
  { inserts, updates, deletes }: PreparedBulk,
  stored: ReadonlyMap<string, Record<string, unknown>>
): Promise<void> {
  if (uniqueKeys.length === 0) return;
  const patches = new Map<string, Record<string, unknown>>();
  for (const { id, patch } of updates) patches.set(id, { ...patches.get(id), ...patch });
  const rows = [
    ...[...patches].map(([id, patch]) => ({ id, patch, values: { ...stored.get(id), ...patch } as Record<string, unknown> })),
    ...inserts.map(({ id, row }) => ({ id, patch: row, values: row })),
  ].filter(({ values }) => values.status !== REMOVED_STATUS);
  const rewritten = new Set([...patches.keys(), ...deletes]);

  const lookups: Promise<void>[] = [];
  for (const key of uniqueKeys) {
    const holders = rows.filter(({ values }) => holdsKey(key, values, statusCan(statusOf(values), 'saveIncomplete')));
    const isChecked = ({ patch }: (typeof rows)[number]): boolean => key.fields.some((field) => field in patch);
    const signature = ({ values }: (typeof rows)[number]): string =>
      JSON.stringify(key.fields.map((field) => uniqueKeyValue(values[field])));
    const taken = new Map(holders.filter((row) => !isChecked(row)).map((row) => [signature(row), row.id]));
    for (const row of holders.filter(isChecked)) {
      const holder = taken.get(signature(row));
      if (holder !== undefined) throw duplicate(key, holder);
      taken.set(signature(row), row.id);
      lookups.push(
        holderOf(collection, key.fields, row.values, rewritten).then((match) => {
          if (match) throw duplicate(key, match.id);
        })
      );
    }
  }
  await Promise.all(lookups);
}
