// packages/functions/src/shared/ai/capabilities/tasks.ts

/**
 * @fileoverview Approval tasks: opening, reading with expiry, the task result
 * @description A capability whose tenant approval mode is `manual` does not run: its validated
 * input is stored as a `working` task and the caller gets `resultType: 'task'` (MCP Tasks / A2A
 * vocabulary). Expiry is a rule of reading, not a job: a `working` task read after `expiresAt`
 * moves to `failed` (compare-and-set, so it cannot also be approved) and reads as failed. The
 * built-ins taskStatus, approve and refuse use these helpers; status changes
 * always go through `TaskStore.transition`.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import type { CallerIdentity, CapabilityResult } from '@donotdev/core/server';

import type { AIStores, AITask } from './stores.js';

/** What a manual-approval call stores. */
export interface TaskInput {
  capability: string;
  contextId: string;
  requester: CallerIdentity;
  /** The validated input the approval will run. */
  input: unknown;
  language: string;
  /** The capability's approval expiry. */
  ttlMs: number;
}

/**
 * Stores a `working` task and returns the task result the caller gets.
 *
 * @param stores - The AI stores
 * @param task - The validated call and its approval expiry
 * @param now - Clock
 * @returns `resultType: 'task'` with the new task's id, expiry and status
 */
export async function openTask(
  stores: AIStores,
  task: TaskInput,
  now: () => Date
): Promise<CapabilityResult> {
  const createdAt = now();
  const taskId = await stores.tasks.create({
    capability: task.capability,
    contextId: task.contextId,
    requester: task.requester,
    input: task.input,
    language: task.language,
    createdAt: createdAt.toISOString(),
    expiresAt: new Date(createdAt.getTime() + task.ttlMs).toISOString(),
  });
  return { resultType: 'task', task: { taskId, ttlMs: task.ttlMs, status: 'working' } };
}

/**
 * Reads a task, expiry applied: a `working` task past `expiresAt` is moved to `failed` first
 * (an expired approval is refused by time). Whoever wins the race (an approver or the expiry),
 * the task is read once settled.
 *
 * @param stores - The AI stores
 * @param taskId - The task
 * @param now - Clock
 * @returns The task, or null when unknown
 */
export async function readTask(
  stores: AIStores,
  taskId: string,
  now: () => Date
): Promise<AITask | null> {
  const task = await stores.tasks.get(taskId);
  if (task?.status !== 'working' || Date.parse(task.expiresAt) > now().getTime()) return task;
  await stores.tasks.transition(taskId, 'working', 'failed');
  return stores.tasks.get(taskId);
}

/**
 * The task result of a stored task: `ttlMs` is the time left before expiry (0 once settled or
 * expired).
 *
 * @param task - A task read with {@link readTask}
 * @param now - Clock
 * @returns `resultType: 'task'`
 */
export function taskResult(task: AITask, now: () => Date): CapabilityResult<never> {
  const left = task.status === 'working' ? Date.parse(task.expiresAt) - now().getTime() : 0;
  return {
    resultType: 'task',
    task: { taskId: task.taskId, ttlMs: Math.max(0, left), status: task.status },
  };
}
