// packages/functions/src/shared/ai/capabilities/index.ts

export {
  defineAI,
  defineBrowserCapability,
  defineCapability,
} from './define.js';
export type {
  AIDefinition,
  AIRegistry,
  Capability,
  CapabilityContext,
  CapabilityDefinition,
  CapabilityInputSchema,
  CapabilitySpec,
  FactDeclaration,
  RouteClassifier,
  ServerFill,
} from './define.js';
export { evaluateWhen, UNRESOLVED, validateWhen, whenFacts } from './when.js';
export type { FactMap, FactType } from './when.js';
export { createFactResolver } from './caller.js';
export type { FactResolver } from './caller.js';
export {
  ELICITATION_FORMATS,
  isElicitationField,
  objectFields,
  toCapabilitySchema,
} from './schema.js';
export { describeTools, localizeInputSchema, localizeOutputSchema, toOpenApi } from './describe.js';
export type { McpTool } from './describe.js';
export {
  aiError,
  AILanguageSchema,
  allowedActions,
  CapabilityCallSchema,
  capabilityAllowed,
  ContextIdSchema,
  runCapability,
  textsFor,
} from './run.js';
export type {
  AIResponse,
  CapabilityRequest,
  CapabilityResponse,
  RunDeps,
} from './run.js';
export {
  capabilityCard,
  listFor,
  ListRequestSchema,
  typingOf,
} from './list.js';
export type { ListDeps } from './list.js';
export {
  buildRouteRequest,
  CONTACT_CAPABILITY,
  routeText,
  RouteRequestSchema,
} from './route.js';
export type { ChatRouteJev, RouteCounters, RouteDeps } from './route.js';
export { openTask, readTask, taskResult } from './tasks.js';
export type { TaskInput } from './tasks.js';
export {
  AI_MCP_PATH,
  aiOperation,
  aiSubpath,
  describeAI,
  dispatchAI,
} from './dispatch.js';
export type {
  AIHttpRequest,
  AIHttpResponse,
  AIOperation,
} from './dispatch.js';
export { aiLimits, ROUTE_LIMITS } from './limits.js';
export type { AILimits } from './limits.js';
export { PAGE_MAX, PageInputFields, PageOutputFields, PAGING_FIELDS, readPage } from './paging.js';
export type { PageRequest } from './paging.js';
export {
  handleMcp,
  MCP_PROTOCOL_VERSION,
  MCP_RESOURCE_METADATA_PATH,
} from './mcp.js';
export type { AgentToken, McpOptions } from './mcp.js';
export { createMemoryAIStores, DEFAULT_BOT_SETTINGS } from './stores.js';
export type {
  AIStores,
  AITask,
  AITurn,
  ApprovalMode,
  BotSettings,
  MemoryAIStores,
  TaskStore,
} from './stores.js';
export { AI_TEXT_FALLBACK, createTexts, flattenMessages } from './translate.js';
export type {
  Messages,
  MessagesByLanguage,
  TextParams,
  TextSources,
  Texts,
} from './translate.js';
