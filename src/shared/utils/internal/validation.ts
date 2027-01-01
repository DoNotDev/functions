/**
 * @fileoverview Validation utility functions
 * @description Functions for validating environment and data
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { DoNotDevError } from '@donotdev/core/server';

/**
 * Safely parses JSON with error handling
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function safeJsonParse<T = unknown>(json: string): T | null {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/**
 * Validates document data against an optional Valibot schema.
 *
 * W1: Previous stub ignored the schema parameter entirely. Now performs
 * actual schema validation when a schema is provided.
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function validateDocument(
  data: unknown,
  schema?: v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>
): void {
  if (!data || typeof data !== 'object') {
    throw new DoNotDevError('Invalid document data', 'invalid-argument');
  }

  if (Array.isArray(data)) {
    throw new DoNotDevError(
      'Document data cannot be an array',
      'invalid-argument'
    );
  }

  if (schema) {
    const result = v.safeParse(schema, data);
    if (!result.success) {
      const messages = result.issues
        .map(
          (issue) =>
            `${issue.path?.map((item) => String(item.key)).join('.') || 'root'}: ${issue.message}`
        )
        .join('; ');
      throw new DoNotDevError(
        `Validation failed: ${messages}`,
        'invalid-argument',
        { details: { validationErrors: result.issues } }
      );
    }
  }
}
