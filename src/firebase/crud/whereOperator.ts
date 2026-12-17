// packages/functions/src/firebase/crud/whereOperator.ts

/**
 * @fileoverview The Firestore operator of a CRUD where clause
 * @description `CrudOperator` has `contains` (a part of a text, any case), which Firestore has no
 * query for: the Firebase CRUD functions refuse it (`unimplemented`, as the client CRUD does on
 * an adapter without `supportsContains`) instead of handing it to `Query.where`, which would
 * fail with an internal error. Every other operator is passed through; Firestore checks it.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import type { WhereFilterOp } from 'firebase-admin/firestore';

import { DoNotDevError } from '../../shared/utils.js';

/**
 * The Firestore operator of a where clause (a client's filter or a read rule's condition).
 *
 * @param field - The clause's field (named in the refusal)
 * @param operator - The clause's operator
 * @returns The operator for `Query.where`
 * @throws {DoNotDevError} `unimplemented` for `contains`: Firestore has no substring query
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function firestoreWhereOp(field: string, operator: unknown): WhereFilterOp {
  if (operator === 'contains')
    throw new DoNotDevError(`contains on '${field}' is not supported by Firestore`, 'unimplemented', {
      details: { field, operator },
    });
  // why: any other operator is Firestore's to check (it refuses an unknown one)
  return operator as WhereFilterOp;
}
