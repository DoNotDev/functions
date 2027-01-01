/**
 * @fileoverview Firebase functions barrel exports
 * @description Centralized exports for Firebase function implementations
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

export * from './auth/index.js';
export * from './billing/index.js';
export * from './config/index.js';
export * from './crud/index.js';
export * from './helpers/index.js';
export { firestoreIdempotencyKeys } from '../shared/idempotency/firestore.js';
export * from './oauth/index.js';
export * from './scheduled/index.js';

export { createBaseFunction } from './baseFunction.js';

export {
  createCrudFunctions,
  type CrudFunctions,
} from './registerCrudFunctions.js';
