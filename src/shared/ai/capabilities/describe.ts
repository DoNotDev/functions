// packages/functions/src/shared/ai/capabilities/describe.ts

/**
 * @fileoverview The description of the capabilities: MCP tools and the OpenAPI mapping
 * @description One definition is an MCP tool and an OpenAPI operation without an adapter layer:
 * name = `Tool.name` = `operationId`, title (i18n `capability.<name>.title`) = `title` =
 * `summary`, inputSchema = the call's `arguments`, outputSchema = the result's
 * `structuredContent`. Texts are the request language's. Browser capabilities are never
 * described (they are buttons, not endpoints); a server capability is where it is offered
 * (`offeredOn`: `api` for `describe` and OpenAPI, `mcp` for the MCP tools), lists and nested
 * objects included. Fields the server fills from facts are removed:
 * a client value for them would be overwritten anyway. Steppable enums become `oneOf` with
 * titles (MCP elicitation's titled single-select, `anyOf` items for multi-select).
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import { AI_ERROR, AI_LIMITS, IDEMPOTENCY_KEY_FIELD, IDEMPOTENCY_KEY_HEADER } from '@donotdev/core/server';

import type {
  AIPlace,
  CapabilityCaller,
  CapabilityAnnotations,
  FactValue,
  JsonSchema,
} from '@donotdev/core/server';

import { capabilityUnits, isOffered } from './define.js';
import type { AIRegistry, CapabilitySpec } from './define.js';
import { PAGING_FIELDS } from './paging.js';
import type { Texts } from './translate.js';
import { evaluateWhen } from './when.js';

/** An MCP tool (2026-07-28 `Tool` fields). */
export interface McpTool {
  name: string;
  title: string;
  description?: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  annotations: Required<CapabilityAnnotations>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function titledOptions(
  values: readonly unknown[],
  key: (value: string) => string,
  texts: Texts
): { const: string; title: string }[] {
  return values.map((value) => ({
    const: String(value),
    title: texts.find(key(String(value))) ?? String(value),
  }));
}

/** Where the paging fields' texts sit (shared by every list capability). */
const PAGING_TEXTS = 'capability.paging';

/**
 * A schema's properties with their texts, at every depth (objects, arrays of objects): each
 * field's `title` / `description` from `<base>.<path>.title` / `.description`, string enums as
 * titled `oneOf` (`.options.<value>`; record values too), arrays of string enums as titled `anyOf`
 * items. A nested object's (or an array's object items') fields sit under `<path>.fields`, so a
 * field may be named `title` or `options`: `capability.conversation.output.reports.fields.kind.title`.
 * The paging fields (`PAGING_FIELDS`, top level) are every list's: `capability.paging.<field>`.
 */
function localizeProperties(
  json: Record<string, unknown>,
  base: string,
  texts: Texts,
  skip: ReadonlySet<string>,
  top = false
): Record<string, unknown> {
  const source = isRecord(json.properties) ? json.properties : {};
  const properties: Record<string, unknown> = {};
  for (const [field, raw] of Object.entries(source)) {
    if (skip.has(field) || !isRecord(raw)) continue;
    const at = top && PAGING_FIELDS.has(field) ? `${PAGING_TEXTS}.${field}` : `${base}.${field}`;
    properties[field] = localizeProperty(raw, at, texts);
  }
  return properties;
}

function localizeProperty(raw: Record<string, unknown>, at: string, texts: Texts): Record<string, unknown> {
  const option = (value: string) => `${at}.options.${value}`;
  const property: Record<string, unknown> = { ...raw };
  const title = texts.find(`${at}.title`);
  const description = texts.find(`${at}.description`);
  if (title) property.title = title;
  if (description) property.description = description;
  if (Array.isArray(property.enum)) {
    property.oneOf = titledOptions(property.enum, option, texts);
    property.type = 'string';
    delete property.enum;
  }
  if (isRecord(property.properties)) property.properties = localizeProperties(property, `${at}.fields`, texts, new Set());
  if (isRecord(property.items)) {
    if (Array.isArray(property.items.enum)) property.items = { anyOf: titledOptions(property.items.enum, option, texts) };
    else if (isRecord(property.items.properties))
      property.items = { ...property.items, properties: localizeProperties(property.items, `${at}.fields`, texts, new Set()) };
  }
  // records (`v.record`): the value carries the field's texts (an enum value titled like a
  // field's, an object's or an array's items' fields under `.fields`); the title stays on the field
  if (isRecord(property.additionalProperties))
    property.additionalProperties = stripTitle(localizeProperty(property.additionalProperties, at, texts));
  // nullable / optional fields (`anyOf: [{ … }, { type: 'null' }]`): the texts apply to the value
  if (Array.isArray(property.anyOf))
    property.anyOf = property.anyOf.map((member) =>
      isRecord(member) && member.type !== 'null' ? stripTitle(localizeProperty(member, at, texts)) : member
    );
  return property;
}

/** A union member keeps its options and nested texts; the field's title and description stay on the field. */
function stripTitle(member: Record<string, unknown>): Record<string, unknown> {
  const { title: _title, description: _description, ...rest } = member;
  return rest;
}

/**
 * The input schema as clients see it, in the request language: fact-filled fields removed,
 * texts from `capability.<name>.input.<path>.*` ({@link localizeProperties}).
 *
 * @param spec - The capability
 * @param texts - The request's texts
 * @returns Localized JSON Schema
 */
export function localizeInputSchema<P>(spec: CapabilitySpec<P>, texts: Texts): JsonSchema {
  const json = spec.inputJson;
  const factFilled = new Set(
    Object.entries(spec.fill)
      .filter(([, fill]) => typeof fill === 'object')
      .map(([field]) => field)
  );
  const properties = localizeProperties(json, `capability.${spec.name}.input`, texts, factFilled, true);
  const required = Array.isArray(json.required)
    ? json.required.filter((r) => typeof r === 'string' && !factFilled.has(r))
    : [];
  return { ...json, properties, required };
}

/**
 * The output schema as clients see it, in the request language: texts from
 * `capability.<name>.output.<path>.*` ({@link localizeProperties}), so a screen generated from it
 * (a list, a detail) needs nothing else.
 *
 * @param spec - A server capability (it has an output schema)
 * @param texts - The request's texts
 * @returns Localized JSON Schema
 */
export function localizeOutputSchema<P>(spec: CapabilitySpec<P>, texts: Texts): JsonSchema {
  // why: server capabilities always have an output schema (defineCapability requires it)
  const json = spec.outputJson!;
  return { ...json, properties: localizeProperties(json, `capability.${spec.name}.output`, texts, new Set(), true) };
}

/**
 * The tools a caller may call now on one place: server capabilities offered there (`offeredOn`),
 * not disabled, whose `when` holds for the caller's resolved facts (a fact the adapter did not
 * resolve denies; a capability over tables: on at least one table offered there, not switched
 * off, whose `when` holds). With no caller, the place's full catalogue (`describe`, OpenAPI),
 * tables switched off left out.
 *
 * @param ai - The AI registry
 * @param caller - The caller with the facts the whens need, or null for the catalogue
 * @param texts - The request's texts
 * @param place - Where they are listed: `api` (`describe`, OpenAPI) or `mcp`
 * @param disabled - Capabilities the editor turned off
 * @returns The tools
 */
export function describeTools<P>(
  ai: AIRegistry<P>,
  caller: CapabilityCaller | null,
  texts: Texts,
  place: Extract<AIPlace, 'api' | 'mcp'>,
  disabled: readonly string[] = []
): McpTool[] {
  const facts = new Map<string, FactValue>(Object.entries(caller?.facts ?? {}));
  const holds = (when: Parameters<typeof evaluateWhen>[0] | undefined) =>
    caller === null || !when || evaluateWhen(when, facts);
  return ai.capabilities
    .filter(
      (cap) =>
        !cap.browser &&
        !disabled.includes(cap.name) &&
        holds(cap.spec.when) &&
        capabilityUnits(cap).some(
          (unit) => isOffered(unit, [place]) && !disabled.includes(unit.name) && holds(unit.when)
        )
    )
    .map(({ spec }) => {
      const description =
        texts.find(`capability.${spec.name}.description`) ?? spec.description;
      return {
        name: spec.name,
        title: texts.t(`capability.${spec.name}.title`),
        ...(description ? { description } : {}),
        inputSchema: localizeInputSchema(spec, texts),
        outputSchema: localizeOutputSchema(spec, texts),
        annotations: spec.annotations,
      };
    });
}

const ERROR_BODY = {
  type: 'object',
  required: ['error', 'code'],
  properties: { error: { type: 'string' }, code: { type: 'string' } },
} as const;

const ISSUES = {
  type: 'array',
  items: {
    type: 'object',
    required: ['message'],
    properties: { path: { type: 'string' }, message: { type: 'string' } },
  },
} as const;

/**
 * The OpenAPI 3.1 document of the capabilities offered on `api`: one `POST /<basePath>/<name>` per
 * capability (`serverUrl` is the base the `ai` function is served under, `basePath` its path there:
 * `ai`, or a tenant's `ai/<tenantId>`; empty when `serverUrl` is the API's own public address).
 * The request body is the call envelope (`CapabilityCall`) whose `arguments` is the input
 * schema; the 200 response is the result envelope whose `structuredContent` is the output
 * schema. Writing operations require an idempotency key: the `Idempotency-Key` header, else the
 * body field `idempotencyKey`; the description gives how long a completed response is replayed.
 *
 * @param ai - The AI registry
 * @param opts - Server URL (the functions base), the function's path there, the request's texts
 * @returns OpenAPI document
 */
export function toOpenApi<P>(
  ai: AIRegistry<P>,
  opts: { serverUrl: string; basePath: string; texts: Texts }
): Readonly<Record<string, unknown>> {
  const paths: Record<string, unknown> = {};
  for (const tool of describeTools(ai, null, opts.texts, 'api')) {
    const writing = !tool.annotations.readOnlyHint;
    const cap = ai.get(tool.name);
    const approvalMs = Math.max(0, ...(cap ? capabilityUnits(cap) : []).map((unit) => unit.approval?.ttlMs ?? 0));
    const retentionHours = Math.max(AI_LIMITS.IDEMPOTENCY_TTL_MS, approvalMs) / 3_600_000;
    const keyRule = `One per press, replayed for ${retentionHours} h once completed; required, here or in the body field ${IDEMPOTENCY_KEY_FIELD}.`;
    const keySchema = { type: 'string', minLength: 1, maxLength: AI_LIMITS.KEY_MAX, pattern: '^[\\x21-\\x7E]+$' };
    paths[`${opts.basePath === '' ? '' : `/${opts.basePath}`}/${tool.name}`] = {
      post: {
        operationId: tool.name,
        summary: tool.title,
        ...(tool.description ? { description: tool.description } : {}),
        parameters: writing
          ? [
              {
                name: IDEMPOTENCY_KEY_HEADER,
                in: 'header',
                required: false,
                description: keyRule,
                schema: keySchema,
              },
            ]
          : [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['language', 'arguments'],
                properties: {
                  contextId: {
                    type: 'string',
                    description: `The chat conversation (from POST /${opts.basePath}/list) this call is a turn of${writing ? '; required for guests' : ''}. Absent: a call outside a conversation, no turn logged.`,
                  },
                  language: { type: 'string' },
                  arguments: tool.inputSchema,
                  ...(writing
                    ? {
                        [IDEMPOTENCY_KEY_FIELD]: {
                          ...keySchema,
                          description: `For clients that cannot send the ${IDEMPOTENCY_KEY_HEADER} header (the header wins).`,
                        },
                      }
                    : {}),
                  history: {
                    type: 'array',
                    maxItems: AI_LIMITS.HISTORY_ITEMS_MAX,
                    items: {
                      type: 'object',
                      required: ['role', 'text'],
                      properties: {
                        role: { enum: ['user', 'assistant'] },
                        text: { type: 'string', maxLength: AI_LIMITS.HISTORY_TEXT_MAX },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Result (MCP resultType)',
            content: {
              'application/json': {
                schema: {
                  oneOf: [
                    {
                      type: 'object',
                      required: ['resultType', 'structuredContent'],
                      properties: {
                        resultType: { const: 'complete' },
                        structuredContent: tool.outputSchema,
                        actions: { type: 'array' },
                      },
                    },
                    {
                      type: 'object',
                      required: ['resultType', 'isError', 'issues'],
                      properties: {
                        resultType: { const: 'complete' },
                        isError: { const: true },
                        issues: ISSUES,
                      },
                    },
                    {
                      type: 'object',
                      required: ['resultType'],
                      properties: { resultType: { enum: ['input_required', 'task'] } },
                    },
                  ],
                },
              },
            },
          },
          default: {
            description: `Error ({ error, code }: an ERROR_CODES code, or ${Object.values(AI_ERROR).join(', ')})`,
            content: { 'application/json': { schema: ERROR_BODY } },
          },
        },
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: { title: ai.definition.name ?? ai.definition.bot, version: '1' },
    jsonSchemaDialect: 'https://json-schema.org/draft/2020-12/schema',
    servers: [{ url: opts.serverUrl }],
    paths,
  };
}
