// packages/functions/src/supabase/crud/index.ts

/**
 * @fileoverview Supabase CRUD handlers barrel export
 * @description The CRUD function factories (each runs as its caller), the write pipeline and
 * the entity store.
 *
 * @version 0.2.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

export { createSupabaseGetEntity } from './get.js';
export { createSupabaseCreateEntity } from './create.js';
export { createSupabaseUpdateEntity } from './update.js';
export { createSupabaseDeleteEntity } from './delete.js';
export { createSupabaseListEntities } from './list.js';
export { createSupabaseAggregateEntities } from './aggregate.js';
export { createSupabaseBulkEntity } from './bulk.js';
export { createSupabaseUploadFunctions } from './upload.js';
export { createEntityStore } from './entityStore.js';
export { crudTargetOf } from './rows.js';
export { createRow, deleteRow, readRow, updateRow } from './write.js';

export type { CrudFunctionOptions } from './handler.js';
export type { CrudTarget } from './rows.js';
export type { WriteActor } from './write.js';
export type { GetEntityRequest } from './get.js';
export type { CreateEntityRequest } from './create.js';
export type { UpdateEntityRequest } from './update.js';
export type { DeleteEntityRequest } from './delete.js';
export type { ListEntityRequest, ListEntityPage } from './list.js';
export type { AggregateEntityRequest } from './aggregate.js';
export type { BulkEntityRequest } from './bulk.js';
export type { RemoveUploadRequest, SignedUpload, UploadRequest } from './upload.js';
export type {
  EntityStore,
  EntityStoreCondition,
  EntityStoreOperator,
  EntityStoreQuery,
  EntityStoreValues,
} from './entityStore.js';
