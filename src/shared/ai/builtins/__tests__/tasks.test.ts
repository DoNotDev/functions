// packages/functions/src/shared/ai/builtins/__tests__/tasks.test.ts
// Approval: a manual-approval call returns a task; expiry ends a task as failed, on read;
// the admin function's approve (its admin role checked by the adapter) runs the stored input as
// the requester, once (compare-and-set); refuse settles it failed and nothing runs; a settled or
// expired task cannot be approved. Approval needs a person (D14): approve and refuse are refused
// to an agent (`act`), the task staying open; a person may settle their own request. They are not
// capabilities: the `ai` function knows no such path. The mode: the editor's setting, else the
// code's default (D9).

import * as v from 'valibot';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { defineCapability } from '../../capabilities/define';
import { readTask } from '../../capabilities/tasks';
import { clock, harness, staff, t, user } from './builtinsFixture';

const HOUR = 3_600_000;
const refundHandler = vi.fn(async (input: { amount: number }, ctx: { caller: { sub: string | null }; idempotencyKey: string | null }) => ({
  resultType: 'complete' as const,
  structuredContent: { refunded: input.amount, by: ctx.caller.sub ?? 'guest', key: ctx.idempotencyKey ?? '' },
}));

const refund = defineCapability({
  name: 'refund',
  inputSchema: v.object({ amount: v.number() }),
  outputSchema: v.object({ refunded: v.number(), by: v.string(), key: v.string() }),
  annotations: { readOnlyHint: false, destructiveHint: false },
  when: { fact: 'can:signed-in', op: 'truthy' },
  approval: { ttlMs: 48 * HOUR },
  handler: refundHandler,
});

let h: ReturnType<typeof harness>;
let requesterCtx: string;
let taskId: string;

beforeEach(async () => {
  refundHandler.mockClear();
  h = harness([refund], {}, {
    disabled: [],
    approval: { refund: 'manual' },
    texts: {},
  });
  requesterCtx = await h.open(user);
  const res = await h.run(user, requesterCtx, 'refund', { amount: 12 });
  expect(res.body).toMatchObject({ resultType: 'task', task: { status: 'working', ttlMs: 48 * HOUR } });
  taskId = (res.body as { task: { taskId: string } }).task.taskId;
  expect(refundHandler).not.toHaveBeenCalled();
});

const now = () => new Date(clock.at);
const statusOf = async (id: string) => (await readTask(h.stores, id, now))!.status;

describe('task expiry', () => {
  it('expiry ends the task as failed, on read; it can no longer be approved', async () => {
    clock.at += HOUR;
    expect(await statusOf(taskId)).toBe('working');
    clock.at += 47 * HOUR + 1;
    expect(await statusOf(taskId)).toBe('failed');
    expect((await h.stores.tasks.get(taskId))!.status).toBe('failed');
    expect((await h.admin(staff, 'approve', { taskId })).body).toMatchObject({
      isError: true,
      issues: [{ message: t('capability.approve.settled') }],
    });
    expect(refundHandler).not.toHaveBeenCalled();
  });
});

describe('approve and refuse', () => {
  it('are not capabilities: the ai function knows no such path', async () => {
    for (const name of ['approve', 'refuse']) {
      expect(h.ai.get(name)).toBeUndefined();
      expect((await h.run(user, requesterCtx, name, { taskId })).status).toBe(404);
    }
  });

  it('approve runs the stored input as the requester, the task id as key, once', async () => {
    expect((await h.admin(staff, 'approve', { taskId })).body).toMatchObject({
      structuredContent: { taskId, status: 'completed' },
    });
    expect(refundHandler).toHaveBeenCalledTimes(1);
    expect(refundHandler.mock.calls[0]![0]).toEqual({ amount: 12 });
    expect(refundHandler.mock.calls[0]![1]).toMatchObject({ caller: { sub: 'u1' }, idempotencyKey: taskId, contextId: requesterCtx });
    expect((await h.admin(staff, 'approve', { taskId })).body).toMatchObject({ isError: true });
    expect((await h.admin(staff, 'refuse', { taskId })).body).toMatchObject({ isError: true });
    expect(refundHandler).toHaveBeenCalledTimes(1);
    expect(await statusOf(taskId)).toBe('completed');
  });

  it('two approvals at once settle the task once', async () => {
    const [a, b] = await Promise.all([
      h.admin(staff, 'approve', { taskId }),
      h.admin(staff, 'approve', { taskId }),
    ]);
    const settled = [a.body, b.body].filter((body) => 'structuredContent' in (body as object));
    expect(settled).toHaveLength(1);
    expect(refundHandler).toHaveBeenCalledTimes(1);
  });

  it("a requester no longer allowed: the approved run is refused, the task fails", async () => {
    const task = (await h.stores.tasks.get(taskId))!;
    // the requester's account lost its permission since the request
    Object.assign(task, { requester: { sub: 'gone' } });
    expect((await h.admin(staff, 'approve', { taskId })).body).toMatchObject({
      structuredContent: { status: 'failed' },
    });
    expect(refundHandler).not.toHaveBeenCalled();
  });

  it('refuse settles the task failed; nothing runs', async () => {
    expect((await h.admin(staff, 'refuse', { taskId })).body).toMatchObject({
      structuredContent: { taskId, status: 'failed' },
    });
    expect(await statusOf(taskId)).toBe('failed');
    expect(refundHandler).not.toHaveBeenCalled();
  });
});

describe('approval needs a person', () => {
  it('approve and refuse are refused to an agent (act); the task stays working', async () => {
    const agent = { sub: 'a1', act: { sub: 'agent-1' } };
    for (const name of ['approve', 'refuse'])
      expect((await h.admin(agent, name, { taskId })).body, name).toMatchObject({
        isError: true,
        issues: [{ message: t('capability.personOnly.refused') }],
      });
    expect((await h.stores.tasks.get(taskId))!.status).toBe('working');
    expect(refundHandler).not.toHaveBeenCalled();
    // a person then settles it
    expect((await h.admin(staff, 'approve', { taskId })).body).toMatchObject({
      structuredContent: { taskId, status: 'completed' },
    });
  });

  it('a person may approve their own request (no act); the run is on the approver\'s channel', async () => {
    const ctx = await h.open(staff);
    const own = await h.run(staff, ctx, 'refund', { amount: 7 });
    const ownTask = (own.body as { task: { taskId: string } }).task.taskId;
    expect((await h.admin(staff, 'approve', { taskId: ownTask })).body).toMatchObject({
      structuredContent: { taskId: ownTask, status: 'completed' },
    });
    expect(refundHandler).toHaveBeenCalledTimes(1);
    expect(refundHandler.mock.calls[0]![1]).toMatchObject({ caller: { sub: 'a1' }, channel: 'http' });
  });
});

describe('approval mode: the editor over the code default', () => {
  const payoutHandler = vi.fn(async (input: { amount: number }) => ({
    resultType: 'complete' as const,
    structuredContent: { paid: input.amount },
  }));
  const payout = defineCapability({
    name: 'payout',
    inputSchema: v.object({ amount: v.number() }),
    outputSchema: v.object({ paid: v.number() }),
    annotations: { readOnlyHint: false, destructiveHint: true },
    when: { fact: 'can:signed-in', op: 'truthy' },
    approval: { ttlMs: HOUR, default: 'manual' },
    handler: payoutHandler,
  });

  it('a code default of manual waits for a person until the editor sets it automatic', async () => {
    payoutHandler.mockClear();
    const manual = harness([payout]);
    const ctx = await manual.open(user);
    expect((await manual.run(user, ctx, 'payout', { amount: 3 })).body).toMatchObject({
      resultType: 'task',
      task: { status: 'working' },
    });
    expect(payoutHandler).not.toHaveBeenCalled();

    const trusted = harness([payout], {}, { disabled: [], approval: { payout: 'auto' }, texts: {}, retentionDays: null });
    const trustedCtx = await trusted.open(user);
    expect((await trusted.run(user, trustedCtx, 'payout', { amount: 3 })).body).toMatchObject({
      resultType: 'complete',
      structuredContent: { paid: 3 },
    });
    expect(payoutHandler).toHaveBeenCalledTimes(1);
  });

  it('defineAI refuses an approval default that is neither auto nor manual', () => {
    const odd = defineCapability({
      name: 'odd',
      inputSchema: v.object({}),
      outputSchema: v.object({}),
      annotations: { readOnlyHint: false },
      // why: a JS caller may pass anything; the definition check is the guard
      approval: { ttlMs: HOUR, default: 'sometimes' as 'manual' },
      handler: async () => ({ resultType: 'complete', structuredContent: {} }),
    });
    expect(() => harness([odd])).toThrow(/approval default must be "auto" or "manual"/);
  });
});
