// packages/functions/src/shared/ai/builtins/__tests__/tasks.test.ts
// Approval: a manual-approval call returns a task; taskStatus is read-only and for the requester
// only (another caller's task reads like an unknown one); expiry ends a task as failed, on read;
// approve (the app's when) runs the stored input as the requester, once (compare-and-set);
// refuse settles it failed and nothing runs; a settled or expired task cannot be approved.

import * as v from 'valibot';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { defineCapability } from '../../capabilities/define';
import { approve, refuse, taskStatus } from '../tasks';
import { ADMIN, clock, guest, harness, other, staff, t, user } from './builtinsFixture';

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
  h = harness([refund, taskStatus(), approve({ when: ADMIN }), refuse({ when: ADMIN })], {}, {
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

describe('taskStatus', () => {
  it('the requester polls the task; read-only', async () => {
    expect(h.ai.get('taskStatus')!.spec.annotations.readOnlyHint).toBe(true);
    clock.at += HOUR;
    expect((await h.run(user, requesterCtx, 'taskStatus', { taskId }, { key: null })).body).toMatchObject({
      resultType: 'task',
      task: { taskId, status: 'working', ttlMs: 47 * HOUR },
    });
  });

  it("another caller's task answers exactly like an unknown one", async () => {
    const ctx = await h.open(other);
    const strip = (b: unknown) => ({ ...(b as object), _meta: undefined });
    const foreign = await h.run(other, ctx, 'taskStatus', { taskId });
    const unknown = await h.run(other, ctx, 'taskStatus', { taskId: 'nope' });
    expect(strip(foreign.body)).toEqual(strip(unknown.body));
    expect(foreign.body).toMatchObject({ isError: true, issues: [{ path: 'taskId', message: t('capability.taskStatus.unknown') }] });
    const guestCtx = await h.open(guest);
    expect((await h.run(guest, guestCtx, 'taskStatus', { taskId })).body).toMatchObject({ isError: true });
  });

  it('expiry ends the task as failed, on read; it can no longer be approved', async () => {
    clock.at += 48 * HOUR + 1;
    expect((await h.run(user, requesterCtx, 'taskStatus', { taskId })).body).toMatchObject({
      task: { status: 'failed', ttlMs: 0 },
    });
    expect((await h.stores.tasks.get(taskId))!.status).toBe('failed');
    const ctx = await h.open(staff);
    expect((await h.run(staff, ctx, 'approve', { taskId })).body).toMatchObject({
      isError: true,
      issues: [{ message: t('capability.approve.settled') }],
    });
    expect(refundHandler).not.toHaveBeenCalled();
  });
});

describe('approve and refuse', () => {
  it("are gated by the app's when", async () => {
    for (const name of ['approve', 'refuse'])
      expect((await h.run(user, requesterCtx, name, { taskId })).status).toBe(403);
  });

  it('approve runs the stored input as the requester, the task id as key, once', async () => {
    const ctx = await h.open(staff);
    expect((await h.run(staff, ctx, 'approve', { taskId })).body).toMatchObject({
      structuredContent: { taskId, status: 'completed' },
    });
    expect(refundHandler).toHaveBeenCalledTimes(1);
    expect(refundHandler.mock.calls[0]![0]).toEqual({ amount: 12 });
    expect(refundHandler.mock.calls[0]![1]).toMatchObject({ caller: { sub: 'u1' }, idempotencyKey: taskId, contextId: requesterCtx });
    expect((await h.run(staff, ctx, 'approve', { taskId })).body).toMatchObject({ isError: true });
    expect((await h.run(staff, ctx, 'refuse', { taskId })).body).toMatchObject({ isError: true });
    expect(refundHandler).toHaveBeenCalledTimes(1);
    expect((await h.run(user, requesterCtx, 'taskStatus', { taskId })).body).toMatchObject({ task: { status: 'completed' } });
  });

  it('two approvals at once settle the task once', async () => {
    const ctx = await h.open(staff);
    const [a, b] = await Promise.all([
      h.run(staff, ctx, 'approve', { taskId }),
      h.run(staff, ctx, 'approve', { taskId }),
    ]);
    const settled = [a.body, b.body].filter((body) => 'structuredContent' in (body as object));
    expect(settled).toHaveLength(1);
    expect(refundHandler).toHaveBeenCalledTimes(1);
  });

  it("a requester no longer allowed: the approved run is refused, the task fails", async () => {
    const ctx = await h.open(staff);
    const task = (await h.stores.tasks.get(taskId))!;
    // the requester's account lost its permission since the request
    Object.assign(task, { requester: { sub: 'gone' } });
    expect((await h.run(staff, ctx, 'approve', { taskId })).body).toMatchObject({
      structuredContent: { status: 'failed' },
    });
    expect(refundHandler).not.toHaveBeenCalled();
  });

  it('refuse settles the task failed; nothing runs', async () => {
    const ctx = await h.open(staff);
    expect((await h.run(staff, ctx, 'refuse', { taskId })).body).toMatchObject({
      structuredContent: { taskId, status: 'failed' },
    });
    expect((await h.run(user, requesterCtx, 'taskStatus', { taskId })).body).toMatchObject({ task: { status: 'failed' } });
    expect(refundHandler).not.toHaveBeenCalled();
  });
});
