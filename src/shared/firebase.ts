/**
 * @fileoverview Firebase data transformation utilities for functions
 * @description Server-safe functions for converting data between Firebase and application formats
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type {  FirestoreTimestamp } from '@donotdev/core/server';

/**
 * Create a server-safe version of the Timestamp creation
 * @param date - The Date object to convert
 * @returns A representation of the timestamp
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function createTimestamp(date: Date): FirestoreTimestamp {
  return {
    seconds: Math.floor(date.getTime() / 1000),
    nanoseconds: (date.getTime() % 1000) * 1000000,
    toDate: () => new Date(date),
    toMillis: () => date.getTime(),
    isEqual: (other: FirestoreTimestamp) =>
      other.seconds === Math.floor(date.getTime() / 1000) &&
      other.nanoseconds === (date.getTime() % 1000) * 1000000,
    valueOf: () =>
      `Timestamp(seconds=${Math.floor(date.getTime() / 1000)}, nanoseconds=${(date.getTime() % 1000) * 1000000})`,
  };
}

/**
 * Converts a Date or ISO string to a Firestore Timestamp.
 * @param date - The date to convert (string or Date)
 * @returns The Firestore Timestamp
 * @throws Error if the date is invalid
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function toTimestamp(date: string | Date): FirestoreTimestamp {
  try {
    if (typeof date === 'string') {
      const parsed = new Date(date);
      if (isNaN(parsed.getTime())) {
        throw new Error(`Invalid date string format: ${date}`);
      }
      return createTimestamp(parsed);
    }
    if (date instanceof Date) {
      if (isNaN(date.getTime())) {
        throw new Error('Invalid Date object');
      }
      return createTimestamp(date);
    }
    throw new Error('Date must be a string or Date object');
  } catch (error) {
    throw new Error(
      `Failed to convert to timestamp: ${error instanceof Error ? error.message : 'Unknown error'}`
    );
  }
}

/**
 * Converts a Firestore Timestamp to an ISO string.
 * @param timestamp - The Firestore Timestamp
 * @returns The ISO string representation
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function toISOString(timestamp: FirestoreTimestamp): string {
  return timestamp.toDate().toISOString();
}

/**
 * Checks if a value is a Firestore Timestamp.
 * @param value - The value to check
 * @returns True if the value is a Timestamp
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function isTimestamp(value: unknown): value is FirestoreTimestamp {
  return (
    typeof value === 'object' &&
    value !== null &&
    'seconds' in value &&
    'nanoseconds' in value &&
    'toDate' in value &&
    'toMillis' in value &&
    typeof value.seconds === 'number' &&
    typeof value.nanoseconds === 'number' &&
    typeof value.toDate === 'function' &&
    typeof value.toMillis === 'function'
  );
}

/**
 * Whether a value looks like a Firestore DocumentSnapshot (id, ref, data()).
 */
function isDocumentSnapshotLike(value: object): value is {
  id: unknown;
  ref: unknown;
  // why: Firestore DocumentSnapshot.data() contract; the return is not checked at runtime
  data: () => Record<string, unknown> | undefined;
} {
  return (
    'id' in value &&
    'ref' in value &&
    'data' in value &&
    typeof value.data === 'function'
  );
}

/**
 * Recursively transforms Firestore data to application format by converting Timestamps to ISO strings.
 * @param data - The data to transform
 * @param includeDocumentIds - Whether to include document IDs
 * @returns The transformed data
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function transformFirestoreData<T = unknown>(
  data: T,
  includeDocumentIds: boolean = false
): T {
  if (!data) return data;

  if (
    includeDocumentIds &&
    typeof data === 'object' &&
    data !== null &&
    isDocumentSnapshotLike(data)
  ) {
    const doc = data;
    const documentData = doc.data();
    return {
      id: doc.id,
      ...transformFirestoreData(documentData),
    } as T;
  }

  if (Array.isArray(data)) {
    return data.map((item) => transformFirestoreData(item)) as unknown as T;
  }

  if (isTimestamp(data)) {
    return toISOString(data) as unknown as T;
  }

  if (typeof data === 'object' && data !== null) {
    const transformed: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
      transformed[key] = transformFirestoreData(value);
    }
    return transformed as T;
  }

  return data;
}

/** Whether a value is a plain map. A Firestore value (`FieldValue`, `Timestamp`, reference…) is not. */
function isPlainMap(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

/**
 * Recursively prepares data for Firestore (lists and plain maps; other values are kept) by converting Date objects to ISO strings.
 * ISO strings are kept as-is (no conversion needed).
 * @param data - The data to prepare
 * @param removeFields - Optional array of field names to remove
 * @returns The prepared data
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function prepareForFirestore<T = unknown>(
  data: T,
  removeFields: string[] = []
): T {
  if (!data) return data;

  if (Array.isArray(data)) {
    return data.map((item) =>
      prepareForFirestore(item, removeFields)
    ) as unknown as T;
  }

  if (typeof data === 'object' && data !== null && isPlainMap(data)) {
    const prepared: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
      if (removeFields.includes(key)) {
        continue;
      }

      if (value instanceof Date) {
        prepared[key] = value.toISOString();
      } else {
        prepared[key] = prepareForFirestore(value, removeFields);
      }
    }
    return prepared as T;
  }

  if (data instanceof Date) {
    return data.toISOString() as unknown as T;
  }

  return data;
}
