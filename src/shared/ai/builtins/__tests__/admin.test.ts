import { describe, expect, it } from 'vitest';

import { AI_ADMIN_OPERATIONS } from '@donotdev/core/server';

import { builtins } from '../index';
import { greeting } from '../reply';
import { harness, staff } from './builtinsFixture';

describe('the bot management on the ai function', () => {
  it("the admin function's operations and the CRUD-read or -edited rows are no built-ins, no ai path", async () => {
    const moved = [
      ...AI_ADMIN_OPERATIONS,
      'approvals',
      'conversations',
      'conversation',
      'reports',
      'faqEntries',
      'faqEntrySave',
      'faqEntryDelete',
      'botSettings',
      'botSettingsSave',
      'botVersions',
      'botVersion',
    ];
    for (const name of moved) expect(Object.keys(builtins), name).not.toContain(name);
    const h = harness([greeting()]);
    const ctx = await h.open(staff);
    for (const name of moved) expect((await h.run(staff, ctx, name, {}, { key: 'k' })).status, name).toBe(404);
  });
});
