/**
 * @fileoverview Supabase Edge Functions barrel exports
 * @description All Supabase Edge Function handlers for auth, billing, and OAuth.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

export { createSupabaseHandler } from './baseFunction.js';
export type {
  SupabaseHandlerContext,
  SupabaseHandlerOptions,
} from './baseFunction.js';
export { createEdgeFunction } from './edgeFunction.js';
export type {
  EdgeFunctionContext,
  EdgeFunctionOptions,
} from './edgeFunction.js';

export { effectiveTier } from '../shared/utils.js';
export {
  asCaller,
  CALLER_TOKEN_TTL_SECONDS,
  AUTH_ISSUER_ENV,
  databaseRoleOf,
  GUEST_CALLER,
  GUEST_SESSION,
  mintCallerToken,
  SIGNING_JWK_ENV,
  sessionOfClaims,
  userRoleOf,
  verifyAccessToken,
  withMemberships,
} from './caller.js';
export type { CallerSession } from './caller.js';
export { createAdminClient, SERVICE_CLIENT_MODULES } from './serviceClient.js';
export { callerById } from './auth/databaseRole.js';
export { SITE_KEY_HEADER, VISITOR_ID_HEADER, visitorOf, visitorSession } from './visitor.js';
export type { SiteKeyResolver, VisitorOptions } from './visitor.js';

export { createSupabaseAuthProvider } from './helpers/authProvider.js';

export { createDeleteAccount } from './auth/deleteAccount.js';
export type { DeleteAccountOptions } from './auth/deleteAccount.js';
export { createSetCustomClaims } from './auth/setCustomClaims.js';
export type { SetCustomClaimsOptions } from './auth/setCustomClaims.js';
export { createGetCustomClaims } from './auth/getCustomClaims.js';
export { createRemoveCustomClaims } from './auth/removeCustomClaims.js';
export { createGetUserAuthStatus } from './auth/getUserAuthStatus.js';
export { createListAuthUsers } from './auth/listAuthUsers.js';

export { createCheckoutSession } from './billing/createCheckoutSession.js';
export { createStripeWebhook } from './billing/stripeWebhook.js';
export {
  createSupabaseIdempotencyStore,
  WEBHOOK_EVENTS_SQL,
} from '../shared/billing/supabaseIdempotency.js';
export { ReservationLostError } from '../shared/billing/idempotencyContract.js';
export type {
  IdempotencyStore,
  ReservationResult,
} from '../shared/billing/idempotencyContract.js';
export { createCheckoutAlgorithm } from '../shared/billing/createCheckout.js';
export type { StripeSessionProvider } from '../shared/billing/createCheckout.js';
/** Read-only verification for authenticated app handlers; fulfillment stays in webhooks. */
export { verifyOrderCheckoutAlgorithm } from '../shared/billing/verifyOrderCheckout.js';
/** Separate read dependencies; existing checkout providers need no new methods. */
export type {
  OrderCheckoutBinding,
  VerifyOrderCheckoutDependencies,
} from '../shared/billing/verifyOrderCheckout.js';
export { STRIPE_API_VERSION_PIN } from '../shared/billing/apiVersion.js';
export { createCancelSubscription } from './billing/cancelSubscription.js';
export { createChangePlan } from './billing/changePlan.js';
export { createCustomerPortal } from './billing/createCustomerPortal.js';
export { createRefreshSubscriptionStatus } from './billing/refreshSubscriptionStatus.js';

export {
  createExchangeToken,
  createDisconnect,
  createRefreshToken,
  createGetConnections,
} from './oauth/index.js';

export { resolveModelForTier } from '../shared/ai/resolveModelTier.js';
export {
  classifyAIError,
  mapClassifiedToHTTP,
} from '../shared/ai/classifyAIError.js';
export type {
  AIErrorCode,
  ClassifiedAIError,
} from '../shared/ai/classifyAIError.js';
export { callJev, JevError } from '../shared/ai/jev.js';
export type { JevCallOptions, JevCallResult } from '../shared/ai/jev.js';
export * from '../shared/ai/capabilities/index.js';
export { createAIFunction } from './ai/createAIFunction.js';
export type { AIFunctionOptions } from './ai/createAIFunction.js';
export { createAIAdminFunction } from './ai/createAIAdminFunction.js';
export type { AIAdminFunctionOptions } from './ai/createAIAdminFunction.js';
export { createTenantAIAdminFunction, createTenantAIFunction } from './ai/tenantFunctions.js';
export { createPostgresAIStores } from './ai/postgresStores.js';
export * from '../shared/ai/builtins/index.js';
export * from '../shared/ai/admin/index.js';
export { anthropicChatLLM, ANTHROPIC_API_KEY_ENV, ANTHROPIC_WORKSPACE_ID_ENV } from './ai/anthropic.js';
export * from '../shared/ai/entities/index.js';
export { supabaseEntityPort } from './ai/entityPort.js';

export { createEmailFunction } from './email/createEmailFunction.js';
export {
  handleEmailRequest,
  createResendProvider,
} from '../shared/email/index.js';
export type { EmailProviderAdapter } from '../shared/email/index.js';

export {
  createSupabaseGetEntity,
  createSupabaseCreateEntity,
  createSupabaseUpdateEntity,
  createSupabaseDeleteEntity,
  createSupabaseListEntities,
  createSupabaseAggregateEntities,
  createSupabaseBulkEntity,
  createSupabaseUploadFunctions,
  createEntityStore,
  crudTargetOf,
  createRow,
  readRow,
  updateRow,
  deleteRow,
} from './crud/index.js';
export { createSupabaseCrudFunctions } from './registerCrudFunctions.js';
export type {
  GetEntityRequest,
  CreateEntityRequest,
  UpdateEntityRequest,
  DeleteEntityRequest,
  ListEntityRequest,
  AggregateEntityRequest,
  BulkEntityRequest,
  RemoveUploadRequest,
  SignedUpload,
  UploadRequest,
  CrudFunctionOptions,
  CrudTarget,
  ListEntityPage,
  WriteActor,
  EntityStore,
  EntityStoreCondition,
  EntityStoreOperator,
  EntityStoreOptions,
  EntityStoreQuery,
  EntityStoreValues,
} from './crud/index.js';

export * from '../shared/idempotency/index.js';
export {
  IDEMPOTENCY_SQL,
  POSTGRES_IDEMPOTENCY_LEASE_MS,
  postgresIdempotencyKeys,
} from '../shared/idempotency/postgres.js';
export {
  checkRateLimitWithPostgres,
  isRateLimitBlocked,
  DEFAULT_RATE_LIMITS,
} from './utils/rateLimiter.js';
export type { RateLimitConfig, RateLimitResult } from './utils/rateLimiter.js';
export {
  recordOperationMetrics,
  getFailureRate,
  getOperationCounts,
  getSlowOperations,
} from './utils/monitoring.js';
export type { OperationMetrics } from './utils/monitoring.js';
