// packages/functions/src/shared/idempotency/firestore.ts

/**
 * @fileoverview Idempotency keys on Firestore (Firebase, Vercel)
 * @description One document per key in the `idempotency` collection, each step one transaction
 * (rules: `./index.ts`). The document id is the SHA-256 of the scope (any key text is a valid id;
 * the scope never leaks into ids). The response is stored as JSON text (Firestore refuses nested
 * arrays and `undefined`). `expiresAt` is a Timestamp: enable a TTL policy on
 * `idempotency.expiresAt` so Firestore deletes expired keys.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { RESERVATION_LEASE_MS } from '../billing/idempotencyContract.js';
import { sha256Hex } from './fingerprint.js';
import type { IdempotencyKeys, IdempotencyScope } from './index.js';

/** Firestore collection of the keys. */
const COLLECTION = 'idempotency';

/** A key document as stored. */
const KeyDocSchema = v.object({
  fingerprint: v.string(),
  ownerToken: v.string(),
  lockedUntil: v.number(),
  response: v.nullable(v.string()),
  expiresAt: v.custom<{ toMillis(): number }>(
    (value) =>
      typeof value === 'object' &&
      value !== null &&
      typeof (value as { toMillis?: unknown }).toMillis === 'function',
    'expiresAt must be a Firestore Timestamp'
  ),
});

/**
 * Idempotency keys on Firestore. A running key is held for the billing webhooks' lease
 * (`RESERVATION_LEASE_MS`: the longest Firebase / Vercel function run plus a margin).
 *
 * @returns The store
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function firestoreIdempotencyKeys(): IdempotencyKeys {
  const load = async (scope: IdempotencyScope) => {
    const { getFirebaseAdminFirestore, Timestamp } =
      await import('@donotdev/firebase/server');
    const firestore = getFirebaseAdminFirestore();
    const id = await sha256Hex(
      `${scope.caller}\u0000${scope.operation}\u0000${scope.key}`
    );
    return {
      firestore,
      Timestamp,
      ref: firestore.collection(COLLECTION).doc(id),
    };
  };
  /** Runs `change` on the owner's running key in a transaction; false when not held. */
  const owned = async (
    scope: IdempotencyScope,
    owner: string,
    change: (
      tx: FirebaseFirestore.Transaction,
      ref: FirebaseFirestore.DocumentReference
    ) => void
  ): Promise<boolean> => {
    const { firestore, ref } = await load(scope);
    return firestore.runTransaction(async (tx) => {
      const snapshot = await tx.get(ref);
      if (!snapshot.exists) return false;
      const doc = v.parse(KeyDocSchema, snapshot.data());
      if (doc.ownerToken !== owner || doc.response !== null) return false;
      change(tx, ref);
      return true;
    });
  };
  return {
    async begin(scope, fingerprint, retentionMs) {
      const { firestore, Timestamp, ref } = await load(scope);
      return firestore.runTransaction(async (tx) => {
        const snapshot = await tx.get(ref);
        const now = Date.now();
        if (snapshot.exists) {
          const doc = v.parse(KeyDocSchema, snapshot.data());
          const free =
            doc.expiresAt.toMillis() <= now ||
            (doc.response === null && doc.lockedUntil <= now);
          if (!free) {
            if (doc.fingerprint !== fingerprint)
              return { state: 'mismatch' } as const;
            return doc.response === null
              ? ({ state: 'running' } as const)
              : ({
                  state: 'done',
                  response: JSON.parse(doc.response) as unknown,
                } as const);
          }
        }
        const owner = crypto.randomUUID();
        tx.set(ref, {
          caller: scope.caller,
          operation: scope.operation,
          fingerprint,
          ownerToken: owner,
          lockedUntil: now + RESERVATION_LEASE_MS,
          response: null,
          expiresAt: Timestamp.fromMillis(now + retentionMs),
        });
        return { state: 'new', owner } as const;
      });
    },
    finish: (scope, owner, response) =>
      owned(scope, owner, (tx, ref) =>
        tx.update(ref, { response: JSON.stringify(response) })
      ),
    release: (scope, owner) => owned(scope, owner, (tx, ref) => tx.delete(ref)),
  };
}
