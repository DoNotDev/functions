// packages/functions/src/shared/ai/index.ts

export { handleAIRequest } from './createAIRoute.js';
export type { AIRouteOptions } from './createAIRoute.js';
export { calculateCost } from './costTracker.js';
export { resolveModelForTier } from './resolveModelTier.js';
export { classifyAIError, mapClassifiedToHTTP } from './classifyAIError.js';
export type { AIErrorCode, ClassifiedAIError } from './classifyAIError.js';
export { callJev, JevError } from './jev.js';
export type { JevCallOptions, JevCallResult } from './jev.js';
export {
  ChatRouteRequestSchema,
  buildChatRouteRequest,
  chatRouteTarget,
  routeChatText,
} from './chatRoute.js';
export type { ChatRouteJev } from './chatRoute.js';
