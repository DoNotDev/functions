// packages/functions/src/shared/ai/entities/index.ts

/**
 * @fileoverview Entities as AI capabilities (provider free): `entityCapabilities` (the verbs
 * `browse`, `search`, `get`, `update` over the opted-in tables) and the port a provider
 * implements (`EntityPort`; Supabase: `supabaseEntityPort`).
 *
 * @version 0.2.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

export { ENTITY_SHOWN_DEFAULT, entityCapabilities } from './capabilities.js';
export type { EntityCapabilities, EntityCapabilitiesOptions, EntityTableOptions } from './capabilities.js';
export { entityFields } from './fields.js';
export type { ChoiceField, EntityFields } from './fields.js';
export { ENTITY_FILTER_OPERATORS } from './port.js';
export type {
  EntityFilter,
  EntityFilterOperator,
  EntityPort,
  EntityPortCall,
  EntityRow,
  EntitySearch,
  EntityUpdate,
} from './port.js';
export { SEARCH_FIT_LEVELS } from './rank.js';
export type { EntityLocales } from './texts.js';
