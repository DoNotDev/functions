/**
 * @fileoverview Entity CRUD on Vercel (subpath `@donotdev/functions/vercel/crud`)
 * @description One route handler serving the Firebase CRUD functions of the app's entities:
 * the same access rules, validation, idempotency and rate limits, over Firestore. A subpath of its
 * own because it loads `firebase-functions` and `firebase-admin`, which the `/vercel` entry must
 * not require.
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import type { NextApiRequest, NextApiResponse } from 'next';

import { getAppCheck } from 'firebase-admin/app-check';
import { HttpsError } from 'firebase-functions/v2/https';
import type { CallableRequest } from 'firebase-functions/v2/https';

import { getBearerToken } from '@donotdev/core/server';
import type { Entity } from '@donotdev/core/server';
import {
  getFirebaseAdminApp,
  getFirebaseAdminAuth,
} from '@donotdev/firebase/server';

import { ENFORCE_APP_CHECK } from '../firebase/config/constants.js';
import { createCrudFunctions } from '../firebase/registerCrudFunctions.js';

/** One header of the request, its first value when repeated. */
function headerOf(req: NextApiRequest, name: string): string | null {
  const value = req.headers[name.toLowerCase()];
  return (Array.isArray(value) ? value[0] : value) ?? null;
}

/**
 * The caller of a request: its verified Firebase ID token, none without an `Authorization`
 * header (a guest).
 *
 * @throws {HttpsError} `unauthenticated` when the header holds no valid token
 */
async function authOf(req: NextApiRequest): Promise<CallableRequest['auth']> {
  if (!req.headers.authorization) return undefined;
  const rawToken = getBearerToken({ get: (name) => headerOf(req, name) });
  try {
    if (!rawToken) throw new Error('Not a Bearer token');
    const token = await getFirebaseAdminAuth().verifyIdToken(rawToken);
    return { uid: token.uid, token, rawToken };
  } catch {
    throw new HttpsError('unauthenticated', 'Invalid or expired token');
  }
}

/**
 * The app a request comes from: its verified App Check token (`X-Firebase-AppCheck` header),
 * none without a valid one.
 *
 * @throws {HttpsError} `unauthenticated` without a valid token when `ENFORCE_APP_CHECK=true`
 */
async function appOf(req: NextApiRequest): Promise<CallableRequest['app']> {
  const appToken = headerOf(req, 'X-Firebase-AppCheck');
  if (appToken) {
    try {
      const appCheck = getAppCheck(await getFirebaseAdminApp());
      return await appCheck.verifyToken(appToken);
    } catch (error) {
      console.warn('[AppCheck] Invalid token', error);
    }
  }
  if (ENFORCE_APP_CHECK) {
    throw new HttpsError('unauthenticated', 'Missing or invalid App Check token');
  }
  return undefined;
}

/** The Node request as the callable reads it: Express' `get(header)` over `headers`. */
function rawRequestOf(req: NextApiRequest): CallableRequest['rawRequest'] {
  // why: the CRUD functions read the headers, `get` and the socket only; Express' other members do not exist on Vercel
  return {
    headers: req.headers,
    socket: req.socket,
    get: (name: string) => headerOf(req, name) ?? undefined,
  } as unknown as CallableRequest['rawRequest'];
}

/**
 * The CRUD route of an app's entities, on Vercel functions or a Next.js API route: the
 * operations of `createCrudFunctions` (`get_`, `list_`, `listCard_`, `create_`, `update_`,
 * `delete_`, `bulk_<collection>`) behind one `POST` route.
 *
 * The body names the operation and carries its data, `{ _functionName: 'delete_cars', id }`.
 * Entities, schemas and access rules come from the server only: a name outside the entities is
 * refused (404). The caller is the Firebase ID token of the `Authorization` header, a guest
 * without one. With `ENFORCE_APP_CHECK=true` a request also needs a valid App Check token in its
 * `X-Firebase-AppCheck` header, as the callable functions do. Errors answer `{ error, code, details }` with their HTTP status.
 *
 * @param entities - Object of { key: Entity } (from `import * as entities from 'entities'`)
 * @returns The `(req, res)` route handler
 *
 * @example
 * ```typescript
 * // functions/src/api/crud.ts, served at /api/crud
 * import * as entities from 'entities';
 * import { createVercelCrudFunctions } from '@donotdev/functions/vercel/crud';
 *
 * export default createVercelCrudFunctions(entities);
 * ```
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export function createVercelCrudFunctions(
  entities: Record<string, Entity | unknown>
): (req: NextApiRequest, res: NextApiResponse) => Promise<void> {
  const functions = new Map(Object.entries(createCrudFunctions(entities)));

  return async (req, res) => {
    if (req.method !== 'POST') {
      res.status(405).json({ error: 'Method not allowed' });
      return;
    }
    const { _functionName: name, ...data } = (req.body ?? {}) as Record<
      string,
      unknown
    >;
    if (typeof name !== 'string' || !name) {
      res.status(400).json({ error: 'Missing _functionName in request body' });
      return;
    }
    const callable = functions.get(name);
    if (!callable) {
      res.status(404).json({ error: `Unknown function: ${name}` });
      return;
    }
    try {
      const app = await appOf(req);
      const auth = await authOf(req);
      const result = await callable.run({
        data,
        ...(app && { app }),
        ...(auth && { auth }),
        rawRequest: rawRequestOf(req),
        acceptsStreaming: false,
      });
      res.status(200).json(result);
    } catch (error) {
      if (!(error instanceof HttpsError)) {
        console.error(`[${name}]`, error);
        res
          .status(500)
          .json({ error: 'Internal server error', code: 'internal' });
        return;
      }
      res
        .status(error.httpErrorCode.status)
        .json({
          error: error.message,
          code: error.code,
          details: error.details,
        });
    }
  };
}
