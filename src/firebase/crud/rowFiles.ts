// packages/functions/src/firebase/crud/rowFiles.ts

/**
 * @fileoverview Firebase removal of the files of hard-deleted rows
 * @description The Firebase side of shared/crud/rowFiles.ts: a row's public files are located by
 * their download URL (`/v0/b/<bucket>/o/<path>`, the project's default bucket only: Firebase has
 * one bucket per project) and removed with the Admin SDK, after the shared check kept only the
 * files the caller may remove (`removableRowFiles`: the admin SDK bypasses the storage rules,
 * so that check is the only enforcement) that no remaining document holds (`in` /
 * `array-contains-any` on the deleted values, exact equality: Firestore has no containment).
 * A failure is logged, never failing the delete.
 *
 * @version 0.1.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

import { getStorage } from 'firebase-admin/storage';

import type { AnyEntity, Caller, Entity } from '@donotdev/core/server';
import { getFirebaseAdminApp, getFirebaseAdminFirestore } from '@donotdev/firebase/server';

import { removeFilesOfDeletedRows, uploadFieldsOf } from '../../shared/crud/rowFiles.js';

/** Most values of one Firestore `in` / `array-contains-any` filter. */
const FIRESTORE_DISJUNCTION_MAX = 30;

/** `/v0/b/<bucket>/o/<encoded path>` of a Firebase Storage download URL. */
const DOWNLOAD_URL = /^\/v0\/b\/([^/]+)\/o\/([^/]+)$/;

/**
 * Bucket and path of a Firebase Storage download URL (`getDownloadURL`), or null for any other URL.
 *
 * @param url - A stored file URL
 * @returns Its bucket and path, or null
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export function firebaseFileOfUrl(url: string): { bucket: string; path: string } | null {
  try {
    const match = new URL(url).pathname.match(DOWNLOAD_URL);
    if (!match?.[1] || !match[2]) return null;
    return { bucket: decodeURIComponent(match[1]), path: decodeURIComponent(match[2]) };
  } catch {
    return null;
  }
}

/**
 * Whether the entity stores files: its hard delete reads the row first.
 *
 * @param entity - The entity
 * @returns True when one of its fields is an upload field
 */
export function storesFiles(entity: AnyEntity | Entity): boolean {
  return uploadFieldsOf(entity).length > 0;
}

/**
 * Removes the files of hard-deleted rows the caller may remove and no remaining document
 * holds, from the project's default bucket. Call it after the delete; a failure is logged,
 * never thrown.
 *
 * @param entity - The rows' entity
 * @param rows - The rows as read before the delete
 * @param caller - Who deleted them
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export async function removeDeletedRowFiles(
  entity: AnyEntity | Entity,
  rows: readonly Record<string, unknown>[],
  caller: Caller
): Promise<void> {
  if (rows.length === 0 || !storesFiles(entity)) return;
  let bucket: ReturnType<ReturnType<typeof getStorage>['bucket']>;
  try {
    bucket = getStorage(await getFirebaseAdminApp()).bucket();
  } catch (error) {
    console.error(`[${entity.collection}] files of deleted rows not removed: no storage bucket`, { error });
    return;
  }
  await removeFilesOfDeletedRows(entity, rows, caller, {
    pathOfUrl: (url) => {
      const file = firebaseFileOfUrl(url);
      return file && file.bucket === bucket.name ? file.path : null;
    },
    findHolders: async (field, many, elements) => {
      const values: unknown[] = [];
      for (let at = 0; at < elements.length; at += FIRESTORE_DISJUNCTION_MAX) {
        const chunk = elements.slice(at, at + FIRESTORE_DISJUNCTION_MAX);
        const snapshot = await getFirebaseAdminFirestore()
          .collection(entity.collection)
          .where(field, many ? 'array-contains-any' : 'in', chunk)
          .get();
        for (const doc of snapshot.docs) values.push(doc.get(field));
      }
      return values;
    },
    // One bucket per project: the field's `bucket` names none on Firebase (it throws there)
    remove: async (_name, paths) => {
      await Promise.all(paths.map((path) => bucket.file(path).delete({ ignoreNotFound: true })));
    },
  });
}
