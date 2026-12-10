// packages/functions/src/shared/ai/builtins/tasks.ts

/**
 * @fileoverview Approval built-ins: `taskStatus`, `approve`, `refuse`
 * @description A capability set to manual approval returns a task (V2 section 7). `taskStatus`
 * lets its requester poll it (read-only): expiry is a rule of reading, a `working` task past its
 * `ttlMs` reads, and stays, `failed`. Another caller's task answers exactly like an unknown one.
 * `approve` and `refuse` are gated by the app's `when` (its approvers; no framework permission).
 * Every status change is the store's compare-and-set `transition`: two approvers, or an approval
 * racing the expiry, settle a task once; the loser is told it is settled. `approve` claims the
 * task (`working` → `completed`), then runs its stored input as the requester (`ctx.runTask`:
 * their `when` checked again); a run that does not complete moves it to `failed`. `refuse`
 * moves it to `failed`.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import type { CapabilityResult, TaskStatus, When } from '@donotdev/core/server';

import { defineCapability } from '../capabilities/define.js';
import type { Capability, CapabilityContext } from '../capabilities/define.js';
import { readTask, taskResult } from '../capabilities/tasks.js';
import { logger } from '../../logger.js';
import { fieldError, READ_ONLY } from './common.js';

const TaskInputSchema = v.object({ taskId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)) });

const TASK_STATUSES = ['working', 'input_required', 'completed', 'failed', 'cancelled'] as const satisfies readonly TaskStatus[];

const SettledSchema = v.object({ taskId: v.string(), status: v.picklist(TASK_STATUSES) });

/** Hints of approve / refuse: a write that settles once (a repeat changes nothing more). */
const SETTLE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/**
 * The `taskStatus` built-in: `{ taskId }` → the task (`resultType: 'task'`), for its requester only.
 *
 * @param o - Its `when` (absent: everyone; the requester check stays)
 * @returns The capability
 */
export function taskStatus<P = unknown>(o: { when?: When } = {}): Capability<P> {
  return defineCapability({
    name: 'taskStatus',
    when: o.when,
    inputSchema: TaskInputSchema,
    outputSchema: v.object({ taskId: v.string(), ttlMs: v.number(), status: v.picklist(TASK_STATUSES) }),
    annotations: READ_ONLY,
    handler: async (input, ctx) => {
      const task = await readTask(ctx.stores, input.taskId, ctx.now);
      const { requester } = task ?? {};
      // a guest is known by its context; an account by its sub (whatever agent acts for it)
      const own =
        task !== null &&
        requester?.sub === ctx.caller.sub &&
        (requester.sub !== null || task.contextId === ctx.contextId);
      if (!task || !own) return fieldError('taskId', ctx.t('capability.taskStatus.unknown'));
      return taskResult(task, ctx.now);
    },
  });
}

/** Reads a task still waiting for a decision, or the field error to answer. */
async function waiting<P>(ctx: CapabilityContext<P>, taskId: string) {
  const task = await readTask(ctx.stores, taskId, ctx.now);
  return task?.status === 'working' ? task : null;
}

function settled<P>(ctx: CapabilityContext<P>): CapabilityResult<never> {
  return fieldError('taskId', ctx.t('capability.approve.settled'));
}

/**
 * The `approve` built-in: `{ taskId }` → the task settled `completed` (its input ran) or `failed`.
 *
 * @param o - Its `when` (required: the app's approvers)
 * @returns The capability
 */
export function approve<P = unknown>(o: { when: When }): Capability<P> {
  return defineCapability({
    name: 'approve',
    when: o.when,
    inputSchema: TaskInputSchema,
    outputSchema: SettledSchema,
    annotations: SETTLE,
    handler: async (input, ctx) => {
      const task = await waiting(ctx, input.taskId);
      if (!task || !(await ctx.stores.tasks.transition(task.taskId, 'working', 'completed')))
        return settled(ctx);
      let ran = false;
      try {
        const result = await ctx.runTask(task);
        ran = result.resultType === 'complete' && !('isError' in result);
      } catch (error) {
        logger.error('[ai] approve: the approved task failed to run', { taskId: task.taskId, error });
      }
      if (!ran) await ctx.stores.tasks.transition(task.taskId, 'completed', 'failed');
      return {
        resultType: 'complete',
        structuredContent: { taskId: task.taskId, status: ran ? ('completed' as const) : ('failed' as const) },
      };
    },
  });
}

/**
 * The `refuse` built-in: `{ taskId }` → the task settled `failed`; its input never runs.
 *
 * @param o - Its `when` (required: the app's approvers)
 * @returns The capability
 */
export function refuse<P = unknown>(o: { when: When }): Capability<P> {
  return defineCapability({
    name: 'refuse',
    when: o.when,
    inputSchema: TaskInputSchema,
    outputSchema: SettledSchema,
    annotations: SETTLE,
    handler: async (input, ctx) => {
      const task = await waiting(ctx, input.taskId);
      if (!task || !(await ctx.stores.tasks.transition(task.taskId, 'working', 'failed')))
        return settled(ctx);
      return { resultType: 'complete', structuredContent: { taskId: task.taskId, status: 'failed' as const } };
    },
  });
}
