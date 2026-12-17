// packages/functions/src/vercel/api/crud/list.ts

/**
 * @fileoverview List entities API handler
 * @description Vercel API route for listing entities
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type { NextApiRequest, NextApiResponse } from 'next';

import { filterVisibleFields, hiddenStatusesFor } from '@donotdev/core/server';
import type { ListEntityData } from '@donotdev/core/server';

import { roleCaller } from '../../../shared/crud/access.js';
import { DoNotDevError, handleError } from '../../../shared/errorHandling.js';
import { transformFirestoreData } from '../../../shared/firebase.js';
import { verifyAuthToken } from '../../../shared/utils/internal/auth.js';
import { validateCollectionName } from '../../../shared/utils.js';

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse
) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    // C1: verify JWT — previously only checked header presence.
    const uid = await verifyAuthToken(req);

    const {
      schema,
      limit = 10,
      offset = 0,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: the client supplies the validation schema (known limitation W22); typing needs a server-side entity registry
    } = req.query as unknown as ListEntityData<any> & {
      limit?: string;
      offset?: string;
    };

    if (!schema) {
      handleError(new Error('Missing schema'));
    }

    // W22: Validate collection name from client-supplied schema
    validateCollectionName(schema.metadata.collection);

    // Get documents from Firestore
    const { getFirebaseAdminFirestore } =
      await import('@donotdev/firebase/server');
    const db = getFirebaseAdminFirestore();
    let query: FirebaseFirestore.Query<FirebaseFirestore.DocumentData> =
      db.collection(schema.metadata.collection);

    // CRUD rule 4 (core/schemas crud/read); Vercel routes treat all requests as unauthenticated
    query = query.where('status', 'not-in', [...hiddenStatusesFor(undefined)]);

    // Clamp limit to prevent unbounded queries (max 1000, default 1000)
    const parsedLimit = Math.min(parseInt(limit as string) || 1000, 1000);
    const parsedOffset = parseInt(offset as string) || 0;

    // Apply limit and offset
    query = query.limit(parsedLimit);
    query = query.offset(parsedOffset);

    const snapshot = await query.get();

    // Core visibility rule; the verified caller is treated as 'user' (non-admin)
    const caller = roleCaller({ uid, userRole: 'user' });
    const documents = snapshot.docs.map((doc) => {
      const documentData = transformFirestoreData({
        id: doc.id,
        ...doc.data(),
      });
      return filterVisibleFields(documentData, schema, caller);
    });

    return res.status(200).json({
      documents,
      total: snapshot.size,
      limit: parsedLimit,
      offset: parsedOffset,
    });
  } catch (error) {
    try {
      handleError(error);
    } catch (handledError) {
      // handleError always throws DoNotDevError; narrow for typed access
      if (!(handledError instanceof DoNotDevError)) throw handledError;
      const status = handledError.code === 'invalid-argument' ? 400 : 500;
      return res
        .status(status)
        .json({ error: handledError.message, code: handledError.code });
    }
  }
}
