/**
 * @fileoverview Stored form of unique-key values
 * @description A unique key ignores letter case: every write path of both backends (create,
 * update, bulk) stores the strings of a key lowercased, so an equal comparison finds them.
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import type { UniqueKeyDefinition } from '@donotdev/core/server';

/**
 * A key value as it is stored and compared.
 *
 * @param value - The sent value
 * @returns A string lowercased, any other value as it is
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export function uniqueKeyValue(value: unknown): unknown {
  return typeof value === 'string' ? value.toLowerCase() : value;
}

/**
 * The values with the strings of every unique key lowercased, as they are stored.
 *
 * @param values - The values to write
 * @param uniqueKeys - The entity's unique keys
 * @returns A copy, its key fields lowercased
 *
 * @version 0.2.0
 * @since 0.5.3
 */
export function lowercaseUniqueKeys(
  values: Record<string, unknown>,
  uniqueKeys: readonly UniqueKeyDefinition[]
): Record<string, unknown> {
  const stored = { ...values };
  for (const field of uniqueKeys.flatMap((key) => key.fields)) {
    if (field in stored) stored[field] = uniqueKeyValue(stored[field]);
  }
  return stored;
}
