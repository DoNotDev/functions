/**
 * @fileoverview Date utility functions for functions package
 * @description Self-contained date conversion utilities for server-side functions
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

export { calculateSubscriptionEndDate } from '@donotdev/core/server';

/**
 * Represents a date value in various formats accepted by Firebase.
 * Can be a JavaScript Date, a Firestore Timestamp, or an ISO 8601 string.
 */
export type DateValue = Date | FirestoreTimestamp | string;

/**
 * Interface mimicking Firebase Timestamp for type compatibility
 */
export interface FirestoreTimestamp {
  seconds: number;
  nanoseconds: number;
  toDate(): Date;
  toMillis(): number;
  isEqual(other: FirestoreTimestamp): boolean;
  valueOf(): string;
}

/**
 * Converts various date formats to ISO string
 * Handles Date, FirestoreTimestamp, and string inputs
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function toISOString(date: DateValue): string {
  if (date instanceof Date) {
    return date.toISOString();
  }
  if (typeof date === 'object' && date !== null && 'toDate' in date) {
    if (typeof date.toDate === 'function') {
      return date.toDate().toISOString();
    }
  }

  if (typeof date === 'string') {
    const parsed = new Date(date);
    if (isNaN(parsed.getTime())) {
      throw new Error('Invalid date format');
    }
    return parsed.toISOString();
  }

  // Fallback for any other type
  // why: unreachable for typed callers; keeps the runtime path for untyped values (numbers, plain objects)
  const parsed = new Date(date as unknown as string);
  if (isNaN(parsed.getTime())) {
    throw new Error('Invalid date format');
  }

  return parsed.toISOString();
}
