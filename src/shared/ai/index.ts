// packages/functions/src/shared/ai/index.ts

export { resolveModelForTier } from './resolveModelTier.js';
export { classifyAIError, mapClassifiedToHTTP } from './classifyAIError.js';
export type { AIErrorCode, ClassifiedAIError } from './classifyAIError.js';
export { callJev, JevError } from './jev.js';
export type { JevCallOptions, JevCallResult } from './jev.js';
export {
  ChatRouteRequestSchema,
  buildChatRouteRequest,
  chatRouting,
  routeChatText,
} from './chatRoute.js';
export type { ChatRouteJev } from './chatRoute.js';
export {
  CHAT_PROPOSE_GATE_ID,
  CHAT_PROPOSE_LONG_CONTEXT_CHARS,
  ChatProposeRefusedError,
  ChatProposeRequestSchema,
  buildChatProposeRequest,
  buildChatProposeState,
  chatProposeExcludeId,
  chatProposeFitId,
  chatProposeGroup,
  chatProposeNeedsLongContext,
  proposeChatItems,
  rankChatProposeItems,
} from './chatPropose.js';
export type {
  ChatProposeJev,
  ChatProposeJevRequest,
  ChatProposeScored,
} from './chatPropose.js';
export {
  ChatGenerateRequestSchema,
  buildChatGenerateCheck,
  buildChatGenerateSystem,
  generateChatReply,
  renderChatGenerateStep,
} from './chatGenerate.js';
export type {
  ChatGenerateDeps,
  ChatGenerateLLM,
  ChatGenerateLLMReply,
  ChatGenerateLLMRequest,
  ChatGeneratePrompt,
} from './chatGenerate.js';
export {
  ChatFaqRequestSchema,
  buildChatFaqRequest,
  chatFaqEntries,
  chatFaqMatch,
  matchChatFaq,
} from './chatFaq.js';
export type { ChatFaqEntry } from './chatFaq.js';
export {
  chatCrawlKey,
  chatKnowledgeHash,
  parseChatFaqPage,
  parseSitemap,
  readChatKnowledgeRules,
  sha256Hex,
  syncChatKnowledge,
} from './chatKnowledge.js';
export type {
  ChatFaqPageEntry,
  ChatKnowledgeFeeder,
  ChatKnowledgeRule,
  ChatKnowledgeSourced,
} from './chatKnowledge.js';
