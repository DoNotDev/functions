// packages/functions/src/shared/ai/capabilities/schema.ts

/**
 * @fileoverview Capability schemas as JSON Schema 2020-12, and the elicitation subset
 * @description A capability's Valibot input and output schemas are emitted as JSON Schema 2020-12
 * (`@valibot/to-json-schema`): the one description read by the chatbot store (steps), MCP
 * (`inputSchema`, `outputSchema`) and OpenAPI. The server still validates with Valibot; the JSON
 * Schema is a description, so actions it cannot express (custom checks, transforms) are left out
 * rather than refused. A field the chatbot asks for must fit the MCP elicitation form subset:
 * a flat string (formats email, uri, date, date-time or one of the app's named formats), number,
 * integer, boolean, single-select enum, or multi-select enum.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import { toJsonSchema } from '@valibot/to-json-schema';
import type * as v from 'valibot';

import type { JsonSchema } from '@donotdev/core/server';

/** String formats of the MCP elicitation subset. */
export const ELICITATION_FORMATS: ReadonlySet<string> = new Set([
  'email',
  'uri',
  'date',
  'date-time',
]);

/**
 * A Valibot schema as JSON Schema 2020-12.
 *
 * @param schema - Input or output schema of a capability
 * @returns JSON Schema (with `$schema`)
 */
export function toCapabilitySchema(schema: v.GenericSchema): JsonSchema {
  const json: object = toJsonSchema(schema, {
    target: 'draft-2020-12',
    errorMode: 'ignore',
  });
  // why: the converter's JSONSchema7 is a plain JSON object, which is what JsonSchema names
  return json as JsonSchema;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEnum(schema: Record<string, unknown>): boolean {
  if (Array.isArray(schema.enum))
    return schema.enum.length > 0 && schema.enum.every((o) => typeof o === 'string');
  const list = schema.oneOf ?? schema.anyOf;
  return (
    Array.isArray(list) &&
    list.length > 0 &&
    list.every((o) => isRecord(o) && typeof o.const === 'string')
  );
}

/**
 * Whether one property schema fits the MCP elicitation form subset (the chatbot can ask it as a
 * step). A string format must be standard ({@link ELICITATION_FORMATS}) or one of the app's.
 *
 * @param property - A property of the input JSON Schema
 * @param formats - The app's named formats (`AIDefinition.formats`)
 * @returns True when steppable
 */
export function isElicitationField(
  property: unknown,
  formats: ReadonlySet<string>
): boolean {
  if (!isRecord(property)) return false;
  if (isEnum(property)) return property.type === undefined || property.type === 'string';
  switch (property.type) {
    case 'string':
      return (
        property.format === undefined ||
        (typeof property.format === 'string' &&
          (ELICITATION_FORMATS.has(property.format) || formats.has(property.format)))
      );
    case 'number':
    case 'integer':
    case 'boolean':
      return true;
    case 'array':
      return isRecord(property.items) && isEnum(property.items);
    default:
      return false;
  }
}

/** The properties and required list of an object JSON Schema. */
export function objectFields(schema: JsonSchema): {
  properties: Readonly<Record<string, unknown>>;
  required: readonly string[];
} {
  return {
    properties: isRecord(schema.properties) ? schema.properties : {},
    required: Array.isArray(schema.required)
      ? schema.required.filter((r): r is string => typeof r === 'string')
      : [],
  };
}
