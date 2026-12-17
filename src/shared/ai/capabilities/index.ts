// packages/functions/src/shared/ai/capabilities/index.ts

export {
  capabilityUnits,
  defineAI,
  defineBrowserCapability,
  defineCapability,
  TABLE_FIELD,
  tableOf,
  tableUnitName,
} from './define.js';
export type {
  AIAdminContext,
  AIChannel,
  AIDefinition,
  AIPersona,
  AIRegistry,
  AIView,
  AIWelcomeVariant,
  Capability,
  CapabilityContext,
  CapabilityAsks,
  CapabilityDefinition,
  CapabilityInputSchema,
  CapabilityOrigin,
  CapabilitySpec,
  CapabilityTable,
  CapabilityUnit,
  FactDeclaration,
  RouteClassifier,
  ServerFill,
} from './define.js';
export {
  describeWhen,
  evaluateWhen,
  UNRESOLVED,
  validateWhen,
  whenFacts,
  whenHoldsFor,
} from './when.js';
export type { FactMap, FactType } from './when.js';
export { aiFile, fileFieldsOf, fileRefsOf } from './files.js';
export type { CapabilityInput } from './files.js';
export { byAgent, createFactResolver, createPersonaResolver } from './caller.js';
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
  approvalOf,
  CapabilityCallSchema,
  capabilityAllowed,
  capabilityGates,
  ContextIdSchema,
  runCapability,
  textsFor,
  unitAllowed,
  unitOf,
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
export { openTask, readTask } from './tasks.js';
export type { TaskInput } from './tasks.js';
export { agentsSummary } from './agents.js';
export type { AgentCapability, AgentsSummary } from './agents.js';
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
export { PAGE_MAX, PageInputFields, PageOutputFields, pageOf, PAGING_FIELDS, readPage } from './paging.js';
export type { PageRequest, RowKey } from './paging.js';
export { scriptOf } from './script.js';
export type { AIScript } from './script.js';
export {
  handleMcp,
  MCP_PROTOCOL_VERSION,
  MCP_RESOURCE_METADATA_PATH,
} from './mcp.js';
export type { AgentToken, McpOptions } from './mcp.js';
export { createMemoryAIStores, settingsFor } from './stores.js';
export type {
  AIStores,
  AITask,
  AITurn,
  ApprovalMode,
  ApprovalSource,
  BotDraftEdits,
  BotSettings,
  MemoryAIStores,
  TaskStore,
} from './stores.js';
export { AITestSchema, openTest } from './test.js';
export type { TestRun } from './test.js';
export { AI_TEXT_FALLBACK, createTexts, flattenMessages, textKeyBase } from './translate.js';
export type {
  Messages,
  MessagesByLanguage,
  TextParams,
  TextSources,
  Texts,
} from './translate.js';
