// packages/functions/src/shared/ai/builtins/__tests__/adminBot.test.ts
// The admin function's views of the bot as the code and the settings make it (botTexts,
// botScript, botCapabilities) and its botSettingsPublish and botSettingsRestore; the draft is
// written whole, as the admin's CRUD writes the row:
// - botTexts: one row per key of any layer (framework, app, code description, draft, published),
//   per language its default and overrides; filters (one key exactly, search, capability,
//   overridden, missing in a language, one language); keyset paging by key; an override no
//   default layer defines is an orphan (a plural form of a known key is known);
// - botSettingsPublish: refuses unknown text keys, unknown welcome ids and buttons leading nowhere
//   (an unknown capability, a faq entry neither live nor stored, a faq button without an entry)
//   or to a capability not offered as one (`offeredOn`), which botScript reports too;
// - botScript: personas, welcome variants (who gets them; code, draft and published buttons),
//   scope, the faq entries (answer, permission, feeder, editable; a crawled one only when a button reaches it),
//   broken buttons (an entry deleted after a publish included), overrides of a variant the code no
//   longer has;
// - botCapabilities: the personas with their labels; every capability in definition order with
//   hints, audiences over the personas (a fact a persona leaves out: undecided, never guessed),
//   draft and published switches, approval modes, runs and errors over the period, its schemas,
//   where it is offered (`offeredOn`); `canTest`: the caller's own facts pass `testers` (false
//   without testers, for a non-tester, and for an agent: act);
// - approval (D9, D14): the effective mode is the editor's setting, else the code's default, with
//   its source; an agent (act) can never lower an approval through botSettingsPublish or
//   botSettingsRestore, a person can.

import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { AI_LIMITS } from '@donotdev/core/server';
import type { BotSettings, CallerIdentity } from '@donotdev/core/server';

import type { AIDefinition } from '../../capabilities/define';
import { defineBrowserCapability, defineCapability } from '../../capabilities/define';
import { contact } from '../contact';
import { faq } from '../faq';
import { faqRowHash } from '../faqSync';
import { greeting } from '../reply';
import { ADMIN, clock, editorEntry, fakeMail, harness, staff, t, user } from './builtinsFixture';

/** The publish note every publish needs. */
const NOTE = { note: 'test publish' };

const done = async () => ({ resultType: 'complete' as const, structuredContent: { ok: true as const } });

/** A writing capability with a code description and manual approval possible. */
const refund = defineCapability({
  name: 'refund',
  description: 'Refund an order',
  inputSchema: v.object({}),
  outputSchema: v.object({ ok: v.literal(true) }),
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  approval: { ttlMs: 60_000 },
  handler: done,
});

/** A capability whose when names a count no persona fixes for the pro. */
const myOrders = defineCapability({
  name: 'myOrders',
  when: { all: [{ fact: 'can:pro', op: 'truthy' }, { fact: 'orderCount', op: 'gt', value: 0 }] },
  inputSchema: v.object({}),
  outputSchema: v.object({ ok: v.literal(true) }),
  annotations: { readOnlyHint: true },
  handler: done,
});

/** A write offered on api and mcp only: a list and a nested object the chat cannot ask. */
const parcelLabel = defineCapability({
  name: 'parcelLabel',
  inputSchema: v.object({ lineIds: v.array(v.string()), box: v.object({ length: v.number() }) }),
  outputSchema: v.object({ ok: v.literal(true) }),
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  approval: { ttlMs: 60_000, default: 'manual' },
  offeredOn: ['api', 'mcp'],
  handler: done,
});

const LIVE = [
  {
    language: 'en',
    key: 'beautyYes',
    question: 'Beauty?',
    answer: 'Sign up',
    actions: [{ name: 'openSignup' }, { name: 'faq', arguments: { entry: 'hours' } }],
  },
  { language: 'en', key: 'lonely', question: 'Lonely?', answer: 'Nobody comes here' },
];

const PRO = { fact: 'can:pro', op: 'truthy' } as const;

function app(over: Partial<AIDefinition<unknown>> = {}) {
  return harness(
    [
      faq({ entries: async () => LIVE }),
      contact({ channel: 'mailto' }),
      greeting(),
      refund,
      myOrders,
      defineBrowserCapability({ name: 'openSignup', when: { fact: 'can:signed-in', op: 'falsy' } }),
    ],
    {
      permissions: ['pro'],
      facts: { orderCount: { type: 'number', condition: 'shop.condition.orderCount', resolve: async () => 0 } },
      messages: {
        en: {
          'shop.welcome.pro': 'Hello pro',
          'shop.welcome.guest': 'Hello',
          'shop.yes': 'Yes',
          'shop.persona.guest': 'Guest',
          'shop.persona.pro': 'Pro',
          'shop.condition.orderCount': 'if they have already ordered',
          'shop.items_one': '{{count}} item',
          'shop.items_other': '{{count}} items',
          'capability.openSignup.title': 'Sign up',
          'capability.refund.title': 'Refund',
          'capability.myOrders.title': 'My orders',
        },
        fr: { 'shop.welcome.guest': 'Bonjour', 'capability.faq.title': 'Une question ?' },
      },
      welcome: [
        { id: 'pro', when: PRO, text: 'shop.welcome.pro' },
        {
          id: 'guest',
          text: 'shop.welcome.guest',
          actions: [
            { name: 'faq', arguments: { entry: 'beautyYes' }, title: 'shop.yes' },
            { name: 'faq', arguments: { entry: 'gone' } },
          ],
        },
      ],
      scope: [{ name: 'contact' }],
      personas: [
        {
          id: 'guest',
          label: 'shop.persona.guest',
          facts: { 'can:signed-in': false, 'can:admin': false, 'can:pro': false, orderCount: 0 },
        },
        // the pro's order count depends on the caller: left out
        { id: 'pro', label: 'shop.persona.pro', facts: { 'can:signed-in': true, 'can:admin': false, 'can:pro': true } },
      ],
      ...over,
    }
  );
}

type Row = Record<string, unknown>;
const content = (res: { body: unknown }) =>
  (res.body as { structuredContent: Record<string, unknown> }).structuredContent;
const issuesOf = (res: { body: unknown }) => (res.body as { isError?: true; issues?: { path?: string; message: string }[] }).issues;

type Harness = ReturnType<typeof harness>;

/** The admin's CRUD save of the draft: the whole settings, these parts changed from the current draft. */
async function saveDraft(h: Harness, change: Partial<BotSettings>) {
  const { draft } = await h.stores.settings.read();
  await h.stores.settings.saveDraft({ ...draft, ...change });
}

/** An admin session on a fresh app: a stored editor entry `hours` and a crawled one no button reaches. */
async function session(over: Partial<AIDefinition<unknown>> = {}) {
  const h = app(over);
  h.stores.faqRows.push(editorEntry({ language: 'en', key: 'hours', question: 'Hours?', answer: '9-5' }));
  const crawled = { language: 'en', key: 'site1', question: 'Site?', answer: 'A', permission: null, actions: [], source: null };
  await h.stores.faq.sync('crawl', [{ ...crawled, hash: await faqRowHash(crawled) }]);
  /** The admin's draft save. */
  const save = (change: Partial<BotSettings>) => saveDraft(h, change);
  /** An operation of the admin function, by the admin. */
  const admin = (name: string, args: Record<string, unknown> = {}) => h.admin(staff, name, args);
  return { h, save, admin };
}

describe('botTexts', () => {
  it('one row per key of any layer, with its default and overrides per language', async () => {
    const { save, admin } = await session();
    await save({ texts: { fr: { 'shop.welcome.guest': 'Salut' }, de: { 'capability.faq.title': 'Eine Frage?' } } });
    const { texts } = content(await admin('botTexts', { search: 'shop.welcome.guest' }));
    expect(texts).toEqual([
      {
        key: 'shop.welcome.guest',
        capability: null,
        code: null,
        orphan: false,
        overridden: true,
        values: [
          { language: 'en', default: 'Hello', draft: null, published: null },
          { language: 'de', default: null, draft: null, published: null },
          { language: 'fr', default: 'Bonjour', draft: 'Salut', published: null },
        ],
      },
    ]);
    // a framework key, used by an app capability; a code description no layer has
    const framework = content(await admin('botTexts', { search: 'capability.faq.title', language: 'fr' }));
    expect((framework.texts as Row[])[0]).toMatchObject({
      capability: 'faq',
      values: [{ language: 'fr', default: 'Une question ?', draft: null }],
    });
    const code = content(await admin('botTexts', { search: 'capability.refund.description' }));
    expect((code.texts as Row[])[0]).toMatchObject({ capability: 'refund', code: 'Refund an order', orphan: false });
  });

  it('filters: capability, overridden, missing in a language (no default and no draft there)', async () => {
    const { save, admin } = await session();
    await save({ texts: { de: { 'shop.welcome.guest': 'Hallo' } } });
    const keys = async (args: Record<string, unknown>) =>
      (content(await admin('botTexts', args)).texts as { key: string }[]).map((row) => row.key);
    const faqKeys = await keys({ capability: 'faq' });
    expect(faqKeys.length).toBeGreaterThan(0);
    expect(faqKeys.every((key) => key.startsWith('capability.faq.'))).toBe(true);
    expect(await keys({ overridden: true })).toEqual(['shop.welcome.guest']);
    // the framework's keys (English only here) are missing too: narrowed to the welcome texts
    const missingFr = await keys({ missing: 'fr', search: 'shop.welcome' });
    expect(missingFr).toContain('shop.welcome.pro');
    expect(missingFr).not.toContain('shop.welcome.guest');
    const missingDe = await keys({ missing: 'de', search: 'shop.welcome' });
    expect(missingDe).toContain('shop.welcome.pro');
    expect(missingDe).not.toContain('shop.welcome.guest');
  });

  it('an override no default layer defines is an orphan; a plural form of a known key is not', async () => {
    const { save, admin } = await session();
    await save({ texts: { en: { 'gone.key': 'x', 'shop.items_few': 'a few' } } });
    const rows = content(await admin('botTexts', { overridden: true })).texts as { key: string; orphan: boolean }[];
    expect(rows.map(({ key, orphan }) => [key, orphan])).toEqual([
      ['gone.key', true],
      ['shop.items_few', false],
    ]);
  });

  it('key: that one key exactly, not the keys it prefixes', async () => {
    const { admin } = await session();
    const keys = async (args: Record<string, unknown>) =>
      (content(await admin('botTexts', args)).texts as { key: string }[]).map((row) => row.key);
    expect(await keys({ key: 'shop.welcome.guest' })).toEqual(['shop.welcome.guest']);
    expect(await keys({ key: 'shop.welcome' })).toEqual([]);
    expect(await keys({ key: 'shop.welcome.guest', overridden: true })).toEqual([]);
  });

  it('pages by key: limit, startAfter in; hasMore, lastVisible out; no key twice', async () => {
    const { admin } = await session();
    const all = (content(await admin('botTexts', { limit: 100 })).texts as { key: string }[]).map((row) => row.key);
    const seen: string[] = [];
    let startAfter: string | null = null;
    do {
      const page = content(await admin('botTexts', { limit: 40, startAfter }));
      seen.push(...(page.texts as { key: string }[]).map((row) => row.key));
      startAfter = page.lastVisible as string | null;
    } while (startAfter !== null);
    expect(seen).toEqual([...seen].sort());
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.slice(0, all.length)).toEqual(all);
  });
});

describe('botSettingsPublish checks', () => {
  it('refuses a text key no layer defines; publishes nothing', async () => {
    const { h, save, admin } = await session();
    await save({ texts: { en: { 'nope.key': 'x' } } });
    const res = await admin('botSettingsPublish', NOTE);
    expect(issuesOf(res)).toEqual([{ path: 'texts.en.nope.key', message: expect.stringContaining('nope.key') }]);
    expect((await h.stores.settings.read()).published).toBeNull();
  });

  it('accepts a framework key, an app key, a plural form and a code description', async () => {
    const { save, admin } = await session();
    await save({
      texts: {
        en: { 'capability.faq.title': 'Ask', 'shop.welcome.guest': 'Hi', 'shop.items_few': 'a few' },
        pl: { 'capability.refund.description': 'Zwrot' },
      },
    });
    expect(content(await admin('botSettingsPublish', NOTE))).toEqual({ publishedAt: expect.any(String), versionId: expect.any(String) });
  });

  it('refuses an unknown welcome id and buttons leading nowhere', async () => {
    const { save, admin } = await session();
    await save({
      welcome: { vip: [], guest: [{ name: 'nope' }, { name: 'faq', arguments: { entry: 'missing' } }] },
      scope: [{ name: 'faq' }],
    });
    const issues = issuesOf(await admin('botSettingsPublish', NOTE));
    expect(issues?.map((issue) => issue.path)).toEqual(['welcome.vip', 'welcome.guest.0', 'welcome.guest.1', 'scope.0']);
    expect(issues?.[1]?.message).toContain('nope');
    expect(issues?.[2]?.message).toContain('missing');
  });

  it('refuses a button naming a capability not offered as one; botScript reports it', async () => {
    const { save, admin } = await session({ capabilities: [...app().ai.capabilities, parcelLabel] });
    await save({ welcome: { guest: [{ name: 'parcelLabel' }] }, scope: [{ name: 'parcelLabel' }] });
    const issues = issuesOf(await admin('botSettingsPublish', NOTE));
    expect(issues?.map((issue) => issue.path)).toEqual(['welcome.guest.0', 'scope.0']);
    expect(issues?.[0]?.message).toBe(t('capability.botSettingsPublish.notButton').replace('{{name}}', 'parcelLabel'));
    const script = content(await admin('botScript'));
    expect((script.checks as Row).brokenButtons).toEqual(
      expect.arrayContaining([
        { at: 'welcome.guest.draft.0', name: 'parcelLabel', entry: null, broken: 'button' },
        { at: 'scope.draft.0', name: 'parcelLabel', entry: null, broken: 'button' },
      ])
    );
  });

  it('publishes a welcome text override longer than the recommended line (never refused)', async () => {
    const { save, admin } = await session();
    const long = 'x'.repeat(AI_LIMITS.WELCOME_TEXT_MAX + 1);
    await save({ texts: { fr: { 'shop.welcome.guest': long } } });
    expect(content(await admin('botSettingsPublish', NOTE))).toEqual({ publishedAt: expect.any(String), versionId: expect.any(String) });
  });

  it('refuses manual approval of a capability that defines no approval', async () => {
    const { save, admin } = await session();
    await save({ approval: { greeting: 'manual', refund: 'manual', faq: 'auto' } });
    expect(issuesOf(await admin('botSettingsPublish', NOTE))).toEqual([
      { path: 'approval.greeting', message: expect.stringContaining('greeting') },
    ]);
    await save({ approval: { refund: 'manual', faq: 'auto' } });
    expect(content(await admin('botSettingsPublish', NOTE))).toEqual({ publishedAt: expect.any(String), versionId: expect.any(String) });
  });

  it('publishes buttons to capabilities and to live or stored entries; list serves them', async () => {
    const { h, save, admin } = await session();
    await save({
      welcome: { guest: [{ name: 'faq', arguments: { entry: 'hours' } }, { name: 'openSignup' }] },
      scope: [{ name: 'faq', arguments: { entry: 'beautyYes' } }],
    });
    expect(content(await admin('botSettingsPublish', NOTE))).toEqual({ publishedAt: expect.any(String), versionId: expect.any(String) });
    expect((await h.stores.settings.published('shop')).welcome).toEqual({
      guest: [{ name: 'faq', arguments: { entry: 'hours' } }, { name: 'openSignup' }],
    });
  });
});

describe('botScript', () => {
  it('the tree: personas, welcome variants and who gets them, scope, the entries buttons reach', async () => {
    const { admin } = await session();
    const script = content(await admin('botScript'));
    expect(script.personas).toEqual([
      { id: 'guest', label: 'Guest', facts: { 'can:signed-in': false, 'can:admin': false, 'can:pro': false, orderCount: 0 } },
      { id: 'pro', label: 'Pro', facts: { 'can:signed-in': true, 'can:admin': false, 'can:pro': true } },
    ]);
    const [pro, guestWelcome] = script.welcome as Row[];
    expect(pro).toMatchObject({ id: 'pro', when: 'can:pro', text: 'shop.welcome.pro', audiences: ['pro'], undecided: [], code: [] });
    expect(guestWelcome).toMatchObject({
      id: 'guest',
      when: null,
      audiences: ['guest'],
      draft: null,
      published: null,
      code: [
        { name: 'faq', arguments: { entry: 'beautyYes' }, title: 'shop.yes', label: 'Yes', entry: 'beautyYes', broken: null },
        { name: 'faq', arguments: { entry: 'gone' }, title: null, entry: 'gone', broken: 'entry' },
      ],
    });
    expect(script.scope).toMatchObject({ code: [{ name: 'contact', broken: null }], draft: null, published: null });
    const entries = (script.entries as Row[]).map((e) => [e.key, e.feeder, e.editable]);
    // the crawled entry no button reaches is left out; `lonely`, an app entry no button reaches,
    // is listed and no problem (typed questions reach every entry)
    expect(entries).toEqual([
      ['beautyYes', 'app', false],
      ['lonely', 'app', false],
      ['hours', 'editor', true],
    ]);
    // each entry as stored: what the outline shows and saves back through the faq entries' CRUD
    expect((script.entries as Row[]).find((e) => e.key === 'hours')).toMatchObject({
      language: 'en',
      question: 'Hours?',
      answer: '9-5',
      permission: null,
    });
    expect((script.entries as Row[])[0]).toMatchObject({ answer: 'Sign up', permission: null });
    expect(script.checks).toEqual({
      brokenButtons: [{ at: 'welcome.guest.code.1', name: 'faq', entry: 'gone', broken: 'entry' }],
      unknownWelcome: [],
    });
  });

  it("each table's card buttons once across its verbs, with the row fields they take; a broken one reported", async () => {
    const { ai } = app();
    const overTable = (name: string) =>
      defineCapability({
        name,
        framework: true,
        inputSchema: v.object({ table: v.picklist(['orders']), id: v.optional(v.string()) }),
        outputSchema: v.object({}),
        annotations: { readOnlyHint: true },
        tables: { orders: { actions: [{ name: 'refund', fields: { order: 'id' } }, { name: 'faq', arguments: { entry: 'gone' }, fields: {} }] } },
        handler: async () => ({ resultType: 'complete', structuredContent: {} }),
      });
    const { admin } = await session({
      capabilities: [...ai.capabilities, overTable('browse'), overTable('get')],
      messages: {
        ...ai.definition.messages,
        en: { ...ai.definition.messages?.en, 'capability.browse.input.table.options.orders': 'Orders' },
      },
    });
    const script = content(await admin('botScript'));
    expect(script.cards).toEqual([
      {
        table: 'orders',
        title: 'Orders',
        buttons: [
          { name: 'refund', arguments: {}, title: null, label: 'Refund', entry: null, broken: null, fields: { order: 'id' } },
          expect.objectContaining({ name: 'faq', broken: 'entry', fields: {} }),
        ],
      },
    ]);
    expect((script.checks as Row).brokenButtons).toContainEqual({ at: 'cards.orders.1', name: 'faq', entry: 'gone', broken: 'entry' });
  });

  it("shows the draft's buttons beside the code's, flags an override of a removed variant", async () => {
    const { save, admin } = await session();
    await save({ welcome: { guest: [{ name: 'faq', arguments: { entry: 'lonely' } }], removed: [] } });
    const script = content(await admin('botScript'));
    const guestWelcome = (script.welcome as Row[])[1]!;
    expect(guestWelcome.draft).toEqual([
      { name: 'faq', arguments: { entry: 'lonely' }, title: null, label: expect.any(String), entry: 'lonely', broken: null },
    ]);
    expect((guestWelcome.code as Row[]).length).toBe(2);
    expect((script.checks as Row).unknownWelcome).toEqual([{ id: 'removed', layer: 'draft' }]);
  });

  it('an entry deleted after the publish leaves its buttons broken, reported, never refused at read', async () => {
    const { h, save, admin } = await session();
    await save({ welcome: { guest: [{ name: 'faq', arguments: { entry: 'hours' } }] } });
    expect(content(await admin('botSettingsPublish', NOTE))).toEqual({ publishedAt: expect.any(String), versionId: expect.any(String) });
    // the admin's CRUD delete: the row's status
    h.stores.faqRows.find((row) => row.key === 'hours')!.status = 'deleted';
    const script = content(await admin('botScript'));
    expect((script.checks as Row).brokenButtons).toEqual(
      expect.arrayContaining([
        { at: 'welcome.guest.draft.0', name: 'faq', entry: 'hours', broken: 'entry' },
        { at: 'welcome.guest.published.0', name: 'faq', entry: 'hours', broken: 'entry' },
        { at: 'entries.en.beautyYes.1', name: 'faq', entry: 'hours', broken: 'entry' },
      ])
    );
  });
});

describe('botCapabilities', () => {
  it('every capability in definition order: hints, audiences over the personas, switches, approval, use', async () => {
    const { h, save, admin } = await session();
    const ctx = await h.open(user);
    await h.run(user, ctx, 'greeting');
    await h.run(user, ctx, 'greeting');
    await save({ disabled: ['greeting'], approval: { refund: 'manual' } });
    // the period is [since, now): read a minute after the turns were logged
    clock.at += 60_000;
    const page = content(await admin('botCapabilities', { days: 7 }));
    const rows = page.capabilities as Row[];
    expect(rows.map((row) => row.name)).toEqual(h.ai.capabilities.map((cap) => cap.name));
    const row = (name: string) => rows.find((r) => r.name === name)!;
    expect(row('greeting')).toMatchObject({
      browser: false,
      readOnly: true,
      when: null,
      audiences: ['guest', 'pro'],
      undecided: [],
      enabled: { draft: false, published: true },
      calls: 2,
      errors: 0,
    });
    expect(row('refund')).toMatchObject({
      title: 'Refund',
      description: 'Refund an order',
      readOnly: false,
      destructive: true,
      approval: { draft: 'manual', published: 'auto', manual: true },
    });
    expect(row('greeting')).toMatchObject({ approval: { draft: 'auto', published: 'auto', manual: false } });
    // the guest's preset decides it; the pro's order count depends on the caller
    expect(row('myOrders')).toMatchObject({
      when: 'can:pro and orderCount > 0',
      audiences: [],
      undecided: ['pro'],
      dependsOn: ['orderCount'],
      conditions: ['if they have already ordered'],
      offeredOn: ['chat', 'button', 'api', 'mcp'],
    });
    expect(row('openSignup')).toMatchObject({ browser: true, offeredOn: ['chat', 'button'], audiences: ['guest'], title: 'Sign up', dependsOn: [], conditions: [] });
  });

  it('a persona whose set facts already make the `when` false is settled, never undecided (a guest without an order count)', async () => {
    const { admin } = await session({
      personas: [
        // no orderCount: `can:pro` false settles `can:pro and orderCount > 0`
        { id: 'guest', label: 'shop.persona.guest', facts: { 'can:signed-in': false, 'can:admin': false, 'can:pro': false } },
        { id: 'pro', label: 'shop.persona.pro', facts: { 'can:signed-in': true, 'can:admin': false, 'can:pro': true } },
      ],
    });
    const rows = content(await admin('botCapabilities', { days: 7 })).capabilities as Row[];
    expect(rows.find((r) => r.name === 'myOrders')).toMatchObject({
      audiences: [],
      undecided: ['pro'],
      dependsOn: ['orderCount'],
    });
  });

  it('the personas with their labels; each capability with its schemas as list gives them', async () => {
    const { admin } = await session();
    const page = content(await admin('botCapabilities', { days: 7 }));
    expect(page.personas).toEqual([
      { id: 'guest', label: 'Guest' },
      { id: 'pro', label: 'Pro' },
    ]);
    const rows = page.capabilities as Row[];
    const row = (name: string) => rows.find((r) => r.name === name)!;
    expect(row('refund')).toMatchObject({
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: { ok: expect.objectContaining({ const: true }) } },
    });
    expect(row('openSignup')).toMatchObject({ inputSchema: { type: 'object' }, outputSchema: null });
  });

  it('pages in definition order', async () => {
    const { h, admin } = await session();
    const first = content(await admin('botCapabilities', { days: 7, limit: 4 }));
    const second = content(await admin('botCapabilities', { days: 7, limit: 4, startAfter: first.lastVisible }));
    const names = [...(first.capabilities as Row[]), ...(second.capabilities as Row[])].map((row) => row.name);
    expect(names).toEqual(h.ai.capabilities.slice(0, 8).map((cap) => cap.name));
  });

  it('tells where each capability is offered (`offeredOn`)', async () => {
    const { ai } = app();
    const { admin } = await session({
      capabilities: [...ai.capabilities, parcelLabel],
      messages: { ...ai.definition.messages, en: { ...ai.definition.messages?.en, 'capability.parcelLabel.title': 'Parcel label' } },
    });
    const rows = content(await admin('botCapabilities', { days: 7 })).capabilities as Row[];
    expect(rows.find((row) => row.name === 'greeting')?.offeredOn).toEqual(['chat']);
    expect(rows.find((row) => row.name === 'parcelLabel')).toMatchObject({
      offeredOn: ['api', 'mcp'],
      browser: false,
      approval: { code: 'manual', manual: true },
      inputSchema: { properties: { lineIds: { type: 'array' }, box: { type: 'object' } } },
    });
  });

  it("an entity verb is one row per table (\"<verb>.<table>\"): its own when, switch, approval and use; origin says who wrote each row", async () => {
    const { ai } = app();
    const rowsOf = defineCapability({
      name: 'update',
      framework: true,
      offeredOn: ['api', 'mcp'],
      inputSchema: v.object({ table: v.picklist(['accounts', 'notes']), id: v.string() }),
      outputSchema: v.object({}),
      annotations: { readOnlyHint: false, destructiveHint: true },
      tables: {
        accounts: { when: PRO, approval: { ttlMs: 60_000, default: 'manual' } },
        notes: {},
      },
      handler: async () => ({ resultType: 'complete', structuredContent: {} }),
    });
    const { h, save, admin } = await session({
      capabilities: [...ai.capabilities, rowsOf],
      messages: {
        ...ai.definition.messages,
        en: {
          ...ai.definition.messages?.en,
          'capability.update.title': 'Edit a row',
          'capability.update.accounts.title': 'Account: edit',
          'capability.update.accounts.description': 'Account: change some fields',
          'capability.update.notes.title': 'Note: edit',
          'capability.update.input.table.options.accounts': 'Accounts',
          'capability.update.input.table.options.notes': 'Notes',
        },
      },
    });
    const ctx = await h.open(user);
    await h.run(user, ctx, 'greeting');
    await save({ disabled: ['update.notes'] });
    clock.at += 60_000;
    const rows = content(await admin('botCapabilities', { days: 7 })).capabilities as Row[];
    expect(rows.map((row) => row.name)).toEqual([...ai.capabilities.map((cap) => cap.name), 'update.accounts', 'update.notes']);
    const row = (name: string) => rows.find((r) => r.name === name)!;
    expect(row('update.accounts')).toMatchObject({
      origin: 'framework',
      verb: 'update',
      table: 'accounts',
      tableTitle: 'Accounts',
      title: 'Account: edit',
      description: 'Account: change some fields',
      offeredOn: ['api', 'mcp'],
      when: 'can:pro',
      enabled: { draft: true, published: true },
      approval: { draft: 'manual', code: 'manual', manual: true },
    });
    expect(row('update.notes')).toMatchObject({
      verb: 'update',
      table: 'notes',
      description: null,
      when: null,
      enabled: { draft: false, published: true },
      approval: { code: 'auto', manual: false },
    });
    expect(row('greeting')).toMatchObject({ origin: 'framework', verb: null, table: null, tableTitle: null, calls: 1 });
    expect(row('refund')).toMatchObject({ origin: 'app', verb: null, table: null });
    expect(row('openSignup')).toMatchObject({ origin: 'app' });
  });

  it('canTest: a person whose own facts pass `testers`; never an agent, never without testers', async () => {
    const canTest = async (h: Harness, who: CallerIdentity = staff) =>
      content(await h.admin(who, 'botCapabilities', { days: 7 })).canTest;

    // the app names no testers
    const untested = (await session()).h;
    expect(untested.ai.definition.testers).toBeUndefined();
    expect(await canTest(untested)).toBe(false);

    const { h } = await session({ testers: ADMIN });
    expect(await canTest(h)).toBe(true);
    // an agent acting for the same admin
    expect(await canTest(h, { sub: 'a1', act: { sub: 'agent-1' } })).toBe(false);

    // an admin outside the testers (not a pro): false, fail-closed
    const pros = await session({ testers: PRO });
    expect(await canTest(pros.h)).toBe(false);
  });

  it('canReply / canSyncFaq: the optional operations the app configured', async () => {
    const optional = async (h: Harness) => {
      const { canReply, canSyncFaq } = content(await h.admin(staff, 'botCapabilities', { days: 7 }));
      return { canReply, canSyncFaq };
    };
    expect(await optional(harness([]))).toEqual({ canReply: false, canSyncFaq: false });
    const mail = { email: fakeMail().email, addresses: async () => ({ from: 'a@x.test', to: 'b@x.test' }) };
    const configured = harness([], {}, undefined, {
      reportReply: { mail },
      faqSync: { sitemap: 'https://shop.test/sitemap.xml' },
    });
    expect(await optional(configured)).toEqual({ canReply: true, canSyncFaq: true });
  });

  it('without personas: no audience is claimed', async () => {
    const { admin } = await session({ personas: undefined });
    const rows = content(await admin('botCapabilities', { days: 7 })).capabilities as Row[];
    expect(rows.every((row) => (row.audiences as string[]).length === 0 && (row.undecided as string[]).length === 0)).toBe(true);
  });
});

describe('approval: the effective mode, and only a person lowers it', () => {
  /** A money write: manual by default in code. */
  const payout = defineCapability({
    name: 'payout',
    inputSchema: v.object({}),
    outputSchema: v.object({ ok: v.literal(true) }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    approval: { ttlMs: 60_000, default: 'manual' },
    handler: done,
  });

  function approvals() {
    return harness([refund, payout], {
      messages: { en: { 'capability.refund.title': 'Refund', 'capability.payout.title': 'Payout' } },
    });
  }
  const agent = { sub: 'a1', act: { sub: 'agent-1' } };

  it('botCapabilities: the code default, then the editor setting, with their source', async () => {
    const h = approvals();
    const rows = async () => content(await h.admin(staff, 'botCapabilities', { days: 7 })).capabilities as Row[];
    const row = async (name: string) => (await rows()).find((r) => r.name === name)!;
    expect(await row('payout')).toMatchObject({
      approval: { draft: 'manual', published: 'manual', draftSource: 'code', publishedSource: 'code', code: 'manual', manual: true },
    });
    expect(await row('refund')).toMatchObject({
      approval: { draft: 'auto', published: 'auto', draftSource: 'code', code: 'auto', manual: true },
    });
    await saveDraft(h, { approval: { payout: 'auto' } });
    expect(await row('payout')).toMatchObject({
      approval: { draft: 'auto', published: 'manual', draftSource: 'editor', publishedSource: 'code', code: 'manual' },
    });
  });

  it('botSettingsPublish: an agent cannot publish a draft that lowers the published approval', async () => {
    const h = approvals();
    await saveDraft(h, { approval: { payout: 'auto' } });
    expect(issuesOf(await h.admin(agent, 'botSettingsPublish', NOTE))).toEqual([
      { path: 'approval.payout', message: t('capability.botSettingsSave.agentApproval').replace('{{name}}', 'payout') },
    ]);
    expect((await h.stores.settings.read()).published).toBeNull();
    expect(content(await h.admin(staff, 'botSettingsPublish', NOTE))).toHaveProperty('versionId');
  });

  it("botSettingsRestore: an agent cannot restore lower approval modes; keeping the draft's is open", async () => {
    const h = approvals();
    await saveDraft(h, { approval: { payout: 'auto' } });
    const v1 = content(await h.admin(staff, 'botSettingsPublish', NOTE));
    await saveDraft(h, { approval: {} });
    expect(
      issuesOf(await h.admin(agent, 'botSettingsRestore', { versionId: v1.versionId, approval: true }))
    ).toEqual([expect.objectContaining({ path: 'approval.payout' })]);
    expect((await h.stores.settings.read()).draft.approval).toEqual({});
    expect(content(await h.admin(agent, 'botSettingsRestore', { versionId: v1.versionId }))).toEqual({
      restored: true,
      approvalDiffers: true,
    });
    expect(content(await h.admin(staff, 'botSettingsRestore', { versionId: v1.versionId, approval: true }))).toEqual({
      restored: true,
      approvalDiffers: false,
    });
  });
});
