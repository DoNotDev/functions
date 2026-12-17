// packages/functions/src/shared/ai/builtins/__tests__/admin.test.ts
// The bot's management is no built-in and has no path on the ai function (404): the capabilities
// are the public API, what the bot and agents expose to end users with their rights. The admin
// manages the bot through the admin function (shared/ai/admin, its tests there: publish, restore,
// approve / refuse, report reply, stats, capabilities, texts, script) and the generated CRUD of
// the ai_* entities (the settings, faq entries, reports, versions, turns, tasks, the
// conversations view).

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
