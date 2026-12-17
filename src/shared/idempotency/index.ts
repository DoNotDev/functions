// packages/functions/src/shared/idempotency/index.ts

/**
 * @fileoverview Idempotency of writes through server functions (provider-free rules)
 * @description One rule set for every write a server function makes on a client's key: writing
 * AI capabilities, CRUD create / update (functions mode), OAuth token exchange, custom claims.
 * Stripe semantics:
 *   - a key's scope is the caller + the operation + the key: another caller's key is another key;
 *   - the first input's fingerprint is kept: the same key with another input is refused (422
 *     `AI_ERROR.KEY_REUSED`);
 *   - while the first request runs, the key is held by a lease (the platform's longest function
 *     run, set by the store): a second request gets 409 `AI_ERROR.IN_PROGRESS`; past the lease
 *     the key is free again (a killed run never blocks it);
 *   - only a COMPLETED result is saved and replayed, for the operation's retention (default
 *     `AI_LIMITS.IDEMPOTENCY_TTL_MS`, 24 h); a failure (a throw, or a result the operation does
 *     not count as completed) releases the key, so a retry runs again. A handler with an outside
 *     effect must be atomic or record the effect first: a retry after a crash runs it again.
 * The key travels in the `Idempotency-Key` header, else in the body field `idempotencyKey`
 * (providers that cannot send headers); see {@link readIdempotencyKey}. Each platform brings a
 * store ({@link IdempotencyKeys}): Postgres (`postgres.ts`, one guarded SQL function per step),
 * Firestore (`firestore.ts`, transactions), memory (tests). Billing webhook event dedupe is not
 * this: `shared/billing/idempotency*`.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import {
  AI_ERROR,
  AI_LIMITS,
  ERROR_CODES,
  IDEMPOTENCY_KEY_FIELD,
  IDEMPOTENCY_KEY_HEADER,
} from '@donotdev/core/server';

import { DoNotDevError } from '../errorHandling.js';
import { inputFingerprint } from './fingerprint.js';

export { canonicalJson, inputFingerprint, sha256Hex } from './fingerprint.js';

/** A key: 1 to `AI_LIMITS.KEY_MAX` (255) visible ASCII characters. */
const KEY = new RegExp(`^[\\x21-\\x7E]{1,${AI_LIMITS.KEY_MAX}}$`);

/** Where a key lives: one caller, one operation, one key. */
export interface IdempotencyScope {
  /** The caller: an account id, a guest's handle, `<sub>#<agent>` for an agent. */
  caller: string;
  /** The operation (`create_<collection>`, a capability name...). */
  operation: string;
  key: string;
}

/**
 * What `begin` found: a free key (`new`, now held by `owner` until finished or released), a key
 * still held (`running`), a key first used with another input (`mismatch`), or a completed one
 * with its saved response (`done`).
 */
export type IdempotencyBegin =
  | { state: 'new'; owner: string }
  | { state: 'running' }
  | { state: 'mismatch' }
  | { state: 'done'; response: unknown };

/** A platform's key store. Every step is atomic; `finish` and `release` act only for the owner. */
export interface IdempotencyKeys {
  /** Takes a free, expired or abandoned (lease over) key, else reports its state. */
  begin(
    scope: IdempotencyScope,
    fingerprint: string,
    retentionMs: number
  ): Promise<IdempotencyBegin>;
  /** Saves the completed response (JSON) of the owner's run; false when the owner lost the key. */
  finish(
    scope: IdempotencyScope,
    owner: string,
    response: unknown
  ): Promise<boolean>;
  /** Frees the owner's key after a failure (false: not held by this owner any more). */
  release(scope: IdempotencyScope, owner: string): Promise<boolean>;
}

/**
 * The request's key: the `Idempotency-Key` header, else the body's `idempotencyKey`; null when
 * neither is sent.
 *
 * @param header - The header's value (null / undefined when absent)
 * @param body - The parsed request body
 * @returns The key, or null
 * @throws {DoNotDevError} `invalid-argument` (`AI_ERROR.KEY_INVALID`): not 1-255 visible ASCII
 *   characters, or a body field that is not a string
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function readIdempotencyKey(
  header: string | null | undefined,
  body: unknown
): string | null {
  const field =
    typeof body === 'object' && body !== null
      ? (body as Record<string, unknown>)[IDEMPOTENCY_KEY_FIELD]
      : undefined;
  const key: unknown = header ?? field;
  return key === undefined || key === null ? null : checkedKey(key);
}

/** The key when well-formed, else the `KEY_INVALID` error. */
function checkedKey(key: unknown): string {
  if (typeof key === 'string' && KEY.test(key)) return key;
  throw new DoNotDevError(
    `${IDEMPOTENCY_KEY_HEADER} must be 1 to ${AI_LIMITS.KEY_MAX} visible ASCII characters`,
    ERROR_CODES.INVALID_ARGUMENT,
    { details: { reason: AI_ERROR.KEY_INVALID } }
  );
}

/** One idempotent request: who, what, the key (null: no idempotency), the input fingerprinted. */
export interface IdempotentRequest {
  caller: string;
  operation: string;
  key: string | null;
  /** The validated input: the same key with another input is refused. */
  input: unknown;
  /** How long a completed response is replayed. Default `AI_LIMITS.IDEMPOTENCY_TTL_MS` (24 h). */
  retentionMs?: number;
}

/**
 * Runs `run` once per key (see the file header): without a key it just runs; a completed result
 * of the same caller, operation and key is replayed (JSON round trip); a failure releases the key.
 *
 * @param keys - The platform's key store
 * @param request - Caller, operation, key, input, retention
 * @param run - The write; its result must be JSON
 * @param completed - Whether a result is final (saved and replayed); default: every result. A
 *   result it refuses is returned but releases the key (e.g. a capability's 500)
 * @returns The result, fresh or replayed
 * @throws {DoNotDevError} `already-exists` (`AI_ERROR.IN_PROGRESS`, 409) while the first request
 *   runs; `validation-failed` (`AI_ERROR.KEY_REUSED`, 422) for another input; `invalid-argument`
 *   (`AI_ERROR.KEY_INVALID`) for a malformed key; and whatever `run` throws
 *
 * @example
 * ```typescript
 * const key = readIdempotencyKey(ctx.headers.get(IDEMPOTENCY_KEY_HEADER), data);
 * return idempotent(postgresIdempotencyKeys(createAdminClient()),
 *   { caller: ctx.uid, operation: `create_${collection}`, key, input: data.payload },
 *   () => insert(data.payload));
 * ```
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export async function idempotent<T>(
  keys: IdempotencyKeys,
  request: IdempotentRequest,
  run: () => Promise<T>,
  completed: (result: T) => boolean = () => true
): Promise<T> {
  if (request.key === null) return run();
  const scope: IdempotencyScope = {
    caller: request.caller,
    operation: request.operation,
    key: checkedKey(request.key),
  };
  const begun = await keys.begin(
    scope,
    await inputFingerprint(request.input),
    request.retentionMs ?? AI_LIMITS.IDEMPOTENCY_TTL_MS
  );
  switch (begun.state) {
    case 'running':
      throw new DoNotDevError(
        'The first request with this key is still running',
        ERROR_CODES.ALREADY_EXISTS,
        { details: { reason: AI_ERROR.IN_PROGRESS } }
      );
    case 'mismatch':
      throw new DoNotDevError(
        'This key was first used with another input',
        ERROR_CODES.VALIDATION_FAILED,
        { details: { reason: AI_ERROR.KEY_REUSED } }
      );
    case 'done':
      // why: saved by `finish` from this operation's own completed result
      return begun.response as T;
  }
  let result: T;
  try {
    result = await run();
  } catch (error) {
    await keys.release(scope, begun.owner);
    throw error;
  }
  if (!completed(result)) {
    await keys.release(scope, begun.owner);
    return result;
  }
  // a stored response is JSON: replays return the same JSON as this first answer
  const response: unknown = JSON.parse(JSON.stringify(result));
  if (!(await keys.finish(scope, begun.owner, response)))
    // the run outlived its lease and another request took the key: this result stays unsaved
    console.error(
      `[idempotency] ${scope.operation}: key lost before its result was saved`
    );
  return response as T;
}

/**
 * In-memory {@link IdempotencyKeys} with the same rules as the durable stores (tests, local
 * tools).
 *
 * @param options - Clock, lease (default 1 min)
 * @returns The store
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function memoryIdempotencyKeys(options?: {
  now?: () => Date;
  leaseMs?: number;
}): IdempotencyKeys {
  const now = () => (options?.now ?? (() => new Date()))().getTime();
  const leaseMs = options?.leaseMs ?? 60_000;
  const rows = new Map<
    string,
    {
      fingerprint: string;
      owner: string;
      lockedUntil: number;
      expiresAt: number;
      response?: unknown;
    }
  >();
  const id = (s: IdempotencyScope) =>
    `${s.caller}\u0000${s.operation}\u0000${s.key}`;
  const held = (s: IdempotencyScope, owner: string) => {
    const row = rows.get(id(s));
    return row && row.owner === owner && !('response' in row) ? row : undefined;
  };
  return {
    async begin(scope, fingerprint, retentionMs) {
      const row = rows.get(id(scope));
      const at = now();
      const free =
        !row ||
        row.expiresAt <= at ||
        (!('response' in row) && row.lockedUntil <= at);
      if (free) {
        const owner = crypto.randomUUID();
        rows.set(id(scope), {
          fingerprint,
          owner,
          lockedUntil: at + leaseMs,
          expiresAt: at + retentionMs,
        });
        return { state: 'new', owner };
      }
      if (row.fingerprint !== fingerprint) return { state: 'mismatch' };
      return 'response' in row
        ? { state: 'done', response: row.response }
        : { state: 'running' };
    },
    async finish(scope, owner, response) {
      const row = held(scope, owner);
      if (row) row.response = response;
      return row !== undefined;
    },
    async release(scope, owner) {
      return held(scope, owner) !== undefined && rows.delete(id(scope));
    },
  };
}
