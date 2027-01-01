/**
 * @fileoverview The metric queries count and average in the database, not over a capped read
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  getFailureRate,
  getOperationCounts,
  getSlowOperations,
} from '../utils/monitoring.js';

/** A client whose query answers `result`; `selected` holds the select strings. */
function fakeClient(result: { data: unknown; error: unknown }) {
  const selected: unknown[] = [];
  const query: Record<string, unknown> = {
    then: (resolve: (r: unknown) => unknown) =>
      Promise.resolve(result).then(resolve),
  };
  for (const method of ['eq', 'gte', 'not']) query[method] = () => query;
  query.select = (columns: unknown) => {
    selected.push(columns);
    return query;
  };
  return { client: { from: () => query } as never, selected };
}

describe('operation metrics', () => {
  afterEach(() => vi.restoreAllMocks());

  it('failure rate: from the count of each status', async () => {
    const { client, selected } = fakeClient({
      data: [
        { status: 'success', count: 2997 },
        { status: 'failed', count: 3 },
      ],
      error: null,
    });
    expect(await getFailureRate(client, 'op')).toBeCloseTo(0.1);
    expect(selected).toEqual(['status, count:count()']);
    const none = fakeClient({ data: [], error: null });
    expect(await getFailureRate(none.client, 'op')).toBe(0);
  });

  it('operation counts: one per operation', async () => {
    const { client } = fakeClient({
      data: [{ operation: 'create', count: 4000 }],
      error: null,
    });
    expect(await getOperationCounts(client, 'u1')).toEqual({ create: 4000 });
  });

  it('slow operations: over the threshold, slowest first', async () => {
    const { client } = fakeClient({
      data: [
        { operation: 'fast', avgDuration: '12.5', count: 9 },
        { operation: 'slow', avgDuration: '2000.4', count: 2 },
        { operation: 'slowest', avgDuration: '9000', count: 1 },
      ],
      error: null,
    });
    expect(await getSlowOperations(client, 1000)).toEqual([
      { operation: 'slowest', avgDuration: 9000, count: 1 },
      { operation: 'slow', avgDuration: 2000, count: 2 },
    ]);
  });

  it('a database error is logged, not silent', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { client } = fakeClient({ data: null, error: { message: 'boom' } });
    expect(await getFailureRate(client, 'op')).toBe(0);
    expect(log).toHaveBeenCalled();
  });
});
