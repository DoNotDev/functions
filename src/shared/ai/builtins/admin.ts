// packages/functions/src/shared/ai/builtins/admin.ts

/**
 * @fileoverview The admin built-ins: the bot's data, read and edited through capabilities only
 * @description The `ai_*` tables are server-only (no API role reads or writes them): an admin
 * screen reads and edits them through these capabilities, each gated by the app's `when` (required:
 * there is no framework permission, no role, no admin bypass). Reads: `reports`, `approvals`,
 * `conversations`, `conversation`, `stats`, `faqEntries`, `botSettings`. Writes: `faqEntrySave`,
 * `faqEntryDelete`, `botSettingsSave` (the draft), `botSettingsPublish`. Replying to a report,
 * approving / refusing a task and syncing faq entries are `reportReply`, `approve`, `refuse` and
 * `faqSync`.
 *
 * Screens are generated from these schemas (`outputSchema` → list / detail, `inputSchema` →
 * form): every row is fully typed (formats `uuid`, `email`, `date-time`; enums), and every field's
 * title and enum option titles are texts `capability.<name>.output.<field>.title` / `.options.<value>`
 * (nested fields under `.fields.<field>`; `input` for the input schema), localized by `describe` and
 * MCP `tools/list`. The lists page like a CRUD list (`limit`, `startAfter` in; `hasMore`,
 * `lastVisible` out; `capabilities/paging.ts`).
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import {
  AI_FAQ_FEEDERS,
  AI_REPORT_KINDS,
  CHAT_RATINGS,
  UUID_PATTERN,
} from '@donotdev/core/server';
import type { When } from '@donotdev/core/server';

import { defineCapability } from '../capabilities/define.js';
import type { Capability } from '../capabilities/define.js';
import {
  PageInputFields,
  PageOutputFields,
  readPage,
} from '../capabilities/paging.js';
import type { BotSettings } from '../capabilities/stores.js';
import { fieldError, IsoDateTime, READ_ONLY } from './common.js';
import { FaqEntryInputSchema } from './faqSync.js';

/** Longest stats period, in days. */
const STATS_DAYS_MAX = 366;

/** Longest kept conversation retention, in days (10 years). */
const RETENTION_DAYS_MAX = 3_650;

/** An admin write: no summary text, a key per press, nothing destroyed but its own target. */
const ADMIN_WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const Uuid = v.pipe(v.string(), v.uuid());
const Language = v.pipe(v.string(), v.minLength(2), v.maxLength(35));
const Name = v.pipe(v.string(), v.minLength(1), v.maxLength(120));
const Count = v.pipe(v.number(), v.integer(), v.minValue(0));
const REPORT_STATUSES = ['open', 'replied'] as const;
const TURN_KINDS = ['call', 'route'] as const;
const RESULT_TYPES = ['complete', 'input_required', 'task'] as const;
const ROUTER_OUTCOMES = [
  'clarify',
  'offtopic',
  'abuse',
  'blocked',
  'unavailable',
] as const;

/** A bot's settings, as the editor writes them and the server applies them once published. */
export const BotSettingsSchema = v.object({
  /** Capabilities turned off: called, they answer 403 like a false `when`. */
  disabled: v.array(Name),
  /** Approval mode per capability (absent: automatic). */
  approval: v.record(Name, v.picklist(['auto', 'manual'])),
  /** Text overrides per language (language → text key → text), the last text layer. */
  texts: v.record(Language, v.record(Name, v.string())),
  /** Days the conversations' turns are kept; null: kept until deleted. */
  retentionDays: v.nullable(
    v.pipe(
      v.number(),
      v.integer(),
      v.minValue(1),
      v.maxValue(RETENTION_DAYS_MAX)
    )
  ),
});

const ReportSchema = v.object({
  reportId: Uuid,
  kind: v.picklist(AI_REPORT_KINDS),
  status: v.picklist(REPORT_STATUSES),
  createdAt: IsoDateTime,
  contextId: Uuid,
  sub: v.nullable(v.string()),
  language: Language,
  email: v.nullable(v.pipe(v.string(), v.email())),
  text: v.string(),
  purchase: v.nullable(v.string()),
  page: v.nullable(v.string()),
  appVersion: v.nullable(v.string()),
  reply: v.nullable(v.string()),
  repliedAt: v.nullable(IsoDateTime),
});

const ActionSchema = v.object({
  name: Name,
  arguments: v.optional(v.record(v.string(), v.unknown())),
  title: v.optional(v.string()),
});

/** Settings as the output schema types them (mutable arrays and records). */
function writable(
  settings: BotSettings
): v.InferOutput<typeof BotSettingsSchema> {
  return {
    ...settings,
    disabled: [...settings.disabled],
    approval: { ...settings.approval },
    texts: { ...settings.texts },
  };
}

/** The fields of an admin read: its `when`, required. */
interface AdminOptions {
  /** Who may use it (the app's admins): required, there is no framework permission. */
  when: When;
}

/** `reports`: the reports filed by `contact`, `problem` and `bug`, newest first (in one status when given), one page. */
export function reports<P = unknown>(o: AdminOptions): Capability<P> {
  return defineCapability({
    name: 'reports',
    when: o.when,
    inputSchema: v.object({
      status: v.optional(v.picklist(REPORT_STATUSES)),
      ...PageInputFields,
    }),
    outputSchema: v.object({
      reports: v.array(ReportSchema),
      ...PageOutputFields,
    }),
    annotations: READ_ONLY,
    handler: async (input, ctx) => {
      const { rows, ...paging } = await readPage(
        input,
        (page) => ctx.stores.reports.list(input.status ?? null, page),
        (r) => ({ id: r.reportId, orderBy: { createdAt: r.createdAt } })
      );
      return {
        resultType: 'complete',
        structuredContent: { reports: rows, ...paging },
      };
    },
  });
}

/**
 * `approvals`: the approval tasks waiting for an approver (`working`, not expired), newest first,
 * one page. Settled with `approve` / `refuse`.
 */
export function approvals<P = unknown>(o: AdminOptions): Capability<P> {
  return defineCapability({
    name: 'approvals',
    when: o.when,
    inputSchema: v.object({ ...PageInputFields }),
    outputSchema: v.object({
      tasks: v.array(
        v.object({
          taskId: Uuid,
          capability: Name,
          createdAt: IsoDateTime,
          expiresAt: IsoDateTime,
          requester: v.nullable(v.string()),
          actor: v.nullable(v.string()),
          language: Language,
          contextId: Uuid,
          /** The validated input the capability will run with (its own input schema). */
          input: v.record(v.string(), v.unknown()),
        })
      ),
      ...PageOutputFields,
    }),
    annotations: READ_ONLY,
    handler: async (input, ctx) => {
      const { rows, ...paging } = await readPage(
        input,
        (page) => ctx.stores.tasks.pending(ctx.now().toISOString(), page),
        (t) => ({ id: t.taskId, orderBy: { createdAt: t.createdAt } })
      );
      return {
        resultType: 'complete',
        structuredContent: {
          ...paging,
          tasks: rows.map((task) => ({
            taskId: task.taskId,
            capability: task.capability,
            createdAt: task.createdAt,
            expiresAt: task.expiresAt,
            requester: task.requester.sub,
            actor: task.requester.act?.sub ?? null,
            language: task.language,
            contextId: task.contextId,
            input: task.input as Record<string, unknown>,
          })),
        },
      };
    },
  });
}

/** `conversations`: every conversation of the bot (with `rating: 'down'`, the poorly rated ones), newest first, one page. */
export function conversations<P = unknown>(o: AdminOptions): Capability<P> {
  return defineCapability({
    name: 'conversations',
    when: o.when,
    inputSchema: v.object({ rating: v.optional(v.picklist(['down'])), ...PageInputFields }),
    outputSchema: v.object({
      conversations: v.array(
        v.object({
          contextId: Uuid,
          sub: v.nullable(v.string()),
          startedAt: IsoDateTime,
          lastAt: IsoDateTime,
          turns: Count,
          routes: Count,
          ratingsUp: Count,
          ratingsDown: Count,
        })
      ),
      ...PageOutputFields,
    }),
    annotations: READ_ONLY,
    handler: async (input, ctx) => {
      const { rows, ...paging } = await readPage(
        input,
        (page) => ctx.stores.turns.conversations(page, input.rating),
        (c) => ({ id: c.contextId, orderBy: { lastAt: c.lastAt } })
      );
      return {
        resultType: 'complete',
        structuredContent: { conversations: rows, ...paging },
      };
    },
  });
}

/** `conversation`: one conversation's turns, in order (what was said, what ran, how it ended), one page. */
export function conversation<P = unknown>(o: AdminOptions): Capability<P> {
  return defineCapability({
    name: 'conversation',
    when: o.when,
    // a pattern, not `format: uuid`: a form (and the chat) can ask for it
    inputSchema: v.object({
      contextId: v.pipe(v.string(), v.regex(new RegExp(UUID_PATTERN))),
      ...PageInputFields,
    }),
    outputSchema: v.object({
      turns: v.array(
        v.object({
          seq: v.pipe(v.number(), v.integer(), v.minValue(1)),
          at: IsoDateTime,
          kind: v.picklist(TURN_KINDS),
          text: v.nullable(v.string()),
          reply: v.nullable(v.string()),
          capability: v.nullable(Name),
          outcome: v.optional(v.picklist(ROUTER_OUTCOMES)),
          resultType: v.nullable(v.picklist(RESULT_TYPES)),
          status: v.pipe(v.number(), v.integer()),
          code: v.nullable(v.string()),
          rating: v.nullable(v.picklist(CHAT_RATINGS)),
          sub: v.nullable(v.string()),
          actor: v.nullable(v.string()),
          language: Language,
        })
      ),
      ...PageOutputFields,
    }),
    annotations: READ_ONLY,
    handler: async (input, ctx) => {
      const { rows, ...paging } = await readPage(
        input,
        (page) => ctx.stores.turns.conversation(input.contextId, page),
        (t) => ({ id: String(t.seq), orderBy: { seq: t.seq } })
      );
      return {
        resultType: 'complete',
        structuredContent: {
          turns: rows.map(({ contextId: _c, ...turn }) => turn),
          ...paging,
        },
      };
    },
  });
}

/** `stats`: the turn log of the last `days` days, counted (conversations, calls per capability, outcomes, ratings). */
export function stats<P = unknown>(o: AdminOptions): Capability<P> {
  return defineCapability({
    name: 'stats',
    when: o.when,
    inputSchema: v.object({
      days: v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.maxValue(STATS_DAYS_MAX)
      ),
    }),
    outputSchema: v.object({
      since: IsoDateTime,
      conversations: Count,
      calls: Count,
      routes: Count,
      ratingsUp: Count,
      ratingsDown: Count,
      capabilities: v.array(
        v.object({ capability: Name, calls: Count, errors: Count })
      ),
      outcomes: v.array(
        v.object({ outcome: v.picklist(ROUTER_OUTCOMES), count: Count })
      ),
    }),
    annotations: READ_ONLY,
    handler: async (input, ctx) => {
      const since = new Date(
        ctx.now().getTime() - input.days * 86_400_000
      ).toISOString();
      const counted = await ctx.stores.turns.stats(since);
      return {
        resultType: 'complete',
        structuredContent: {
          since,
          ...counted,
          capabilities: [...counted.capabilities],
          outcomes: [...counted.outcomes],
        },
      };
    },
  });
}

/** `faqEntries`: the faq entries (of one language when given) with their feeder, by language then key, one page. */
export function faqEntries<P = unknown>(o: AdminOptions): Capability<P> {
  return defineCapability({
    name: 'faqEntries',
    when: o.when,
    inputSchema: v.object({
      language: v.optional(Language),
      ...PageInputFields,
    }),
    outputSchema: v.object({
      entries: v.array(
        v.object({
          language: Language,
          key: Name,
          question: v.string(),
          answer: v.string(),
          permission: v.nullable(Name),
          actions: v.array(ActionSchema),
          feeder: v.picklist(AI_FAQ_FEEDERS),
          source: v.nullable(v.pipe(v.string(), v.url())),
        })
      ),
      ...PageOutputFields,
    }),
    annotations: READ_ONLY,
    handler: async (input, ctx) => {
      const { rows, ...paging } = await readPage(
        input,
        (page) => ctx.stores.faq.list(input.language ?? null, page),
        (r) => ({ id: r.key, orderBy: { language: r.language } })
      );
      return {
        resultType: 'complete',
        structuredContent: {
          entries: rows.map((row) => ({ ...row, actions: [...row.actions] })),
          ...paging,
        },
      };
    },
  });
}

/**
 * `faqEntrySave`: creates or replaces an editor entry. An entry the crawl feeds
 * (`faqSync`) is refused: its feeder would overwrite the edit.
 */
export function faqEntrySave<P = unknown>(o: AdminOptions): Capability<P> {
  return defineCapability({
    name: 'faqEntrySave',
    when: o.when,
    inputSchema: FaqEntryInputSchema,
    outputSchema: v.object({ saved: v.literal(true) }),
    annotations: ADMIN_WRITE,
    handler: async (input, ctx) => {
      const saved = await ctx.stores.faq.save({
        language: input.language,
        key: input.key,
        question: input.question,
        answer: input.answer,
        permission: input.permission ?? null,
        actions: input.actions ?? [],
      });
      if (!saved)
        return fieldError('key', ctx.t('capability.faqEntrySave.fed'));
      return {
        resultType: 'complete',
        structuredContent: { saved: true as const },
      };
    },
  });
}

/** `faqEntryDelete`: deletes an editor entry (the crawl's goes through `faqSync`). */
export function faqEntryDelete<P = unknown>(o: AdminOptions): Capability<P> {
  return defineCapability({
    name: 'faqEntryDelete',
    when: o.when,
    inputSchema: v.object({ language: Language, key: Name }),
    outputSchema: v.object({ deleted: v.literal(true) }),
    annotations: { ...ADMIN_WRITE, destructiveHint: true },
    handler: async (input, ctx) => {
      if (!(await ctx.stores.faq.remove(input.language, input.key)))
        return fieldError('key', ctx.t('capability.faqEntryDelete.unknown'));
      return {
        resultType: 'complete',
        structuredContent: { deleted: true as const },
      };
    },
  });
}

/** `botSettings`: the bot's draft settings and the published ones. */
export function botSettings<P = unknown>(o: AdminOptions): Capability<P> {
  return defineCapability({
    name: 'botSettings',
    when: o.when,
    inputSchema: v.object({}),
    outputSchema: v.object({
      draft: BotSettingsSchema,
      published: v.nullable(BotSettingsSchema),
      publishedAt: v.nullable(IsoDateTime),
    }),
    annotations: READ_ONLY,
    handler: async (_input, ctx) => {
      const { draft, published, publishedAt } =
        await ctx.stores.settings.read();
      return {
        resultType: 'complete',
        structuredContent: {
          draft: writable(draft),
          published: published && writable(published),
          publishedAt,
        },
      };
    },
  });
}

/**
 * `botSettingsSave`: changes the draft (each given part replaces the draft's; nothing applies
 * until `botSettingsPublish`).
 */
export function botSettingsSave<P = unknown>(o: AdminOptions): Capability<P> {
  return defineCapability({
    name: 'botSettingsSave',
    when: o.when,
    inputSchema: v.partial(BotSettingsSchema),
    outputSchema: v.object({ saved: v.literal(true) }),
    annotations: ADMIN_WRITE,
    handler: async (input, ctx) => {
      const { draft } = await ctx.stores.settings.read();
      await ctx.stores.settings.saveDraft({ ...draft, ...input });
      return {
        resultType: 'complete',
        structuredContent: { saved: true as const },
      };
    },
  });
}

/** `botSettingsPublish`: the draft becomes the settings the server applies. */
export function botSettingsPublish<P = unknown>(
  o: AdminOptions
): Capability<P> {
  return defineCapability({
    name: 'botSettingsPublish',
    when: o.when,
    inputSchema: v.object({}),
    outputSchema: v.object({ publishedAt: IsoDateTime }),
    annotations: ADMIN_WRITE,
    handler: async (_input, ctx) => {
      const publishedAt = ctx.now().toISOString();
      await ctx.stores.settings.publish(publishedAt);
      return { resultType: 'complete', structuredContent: { publishedAt } };
    },
  });
}
