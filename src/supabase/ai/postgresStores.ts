// packages/functions/src/supabase/ai/postgresStores.ts

/**
 * @fileoverview The AI stores on Postgres (Supabase adapter)
 * @description `AIStores` over the `ai_*` tables of `@donotdev/ai/entities` (`AI_STORAGE`), with
 * the service-role client (the tables are server-only: no API role reads or writes them). Every
 * rule that must be atomic runs in one SQL statement or one guarded SQL function: context open
 * (resume, adoption, new) and check, turn numbering (with the context's last act), idempotency keys (the framework's
 * `idempotency` table, `shared/idempotency/postgres.ts`), task transitions (compare-and-set
 * `UPDATE … WHERE task_status = <from>`), faq reads filtered on the caller's permissions in SQL,
 * the feeders' atomic sync (`ai_faq_read`, `ai_faq_sync`) and the turn counts (`ai_turn_stats`).
 * Rows read back are validated: a row the code cannot read is an error, never a default.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import * as v from 'valibot';

import {
  AI_FAQ,
  AI_FAQ_FEEDERS,
  AI_LIMITS,
  AI_REPORT_KINDS,
  AI_STORAGE,
  CHAT_RATINGS,
  UUID_PATTERN,
} from '@donotdev/core/server';
import type { ChatTurnMessage } from '@donotdev/core/server';

import { BotSettingsSchema } from '../../shared/ai/builtins/admin.js';
import { DEFAULT_BOT_SETTINGS } from '../../shared/ai/capabilities/stores.js';
import type {
  AIConversation,
  AIReport,
  AIStores,
  AITask,
  AITurnRow,
  BotSettings,
  BotSettingsRecord,
  FaqEntry,
} from '../../shared/ai/capabilities/stores.js';
import type { PageRequest } from '../../shared/ai/capabilities/paging.js';
import { keysetFilter } from '../../shared/crud/cursor.js';
import { postgresIdempotencyKeys } from '../../shared/idempotency/postgres.js';

const UUID = new RegExp(UUID_PATTERN);

const TASK_STATUS = v.picklist(['working', 'input_required', 'completed', 'failed', 'cancelled']);

/** A task row as the stores read it. */
function toTask(row: unknown): AITask {
  const task = v.parse(TaskRowSchema, row);
  return {
    taskId: task.id,
    capability: task.capability,
    contextId: task.context_id,
    requester: task.requester,
    input: task.input,
    language: task.language,
    status: task.task_status,
    createdAt: task.created_at,
    expiresAt: task.expires_at,
  };
}

const TaskRowSchema = v.object({
  id: v.string(),
  capability: v.string(),
  context_id: v.string(),
  requester: v.object({
    sub: v.nullable(v.string()),
    act: v.optional(v.object({ sub: v.string() })),
  }),
  input: v.unknown(),
  language: v.string(),
  task_status: TASK_STATUS,
  created_at: v.string(),
  expires_at: v.string(),
});

const ActionsSchema = v.array(
  v.object({
    name: v.string(),
    arguments: v.optional(v.record(v.string(), v.unknown())),
    title: v.optional(v.string()),
  })
);

const FaqRowSchema = v.object({
  key: v.string(),
  question: v.string(),
  answer: v.string(),
  actions: ActionsSchema,
});

const FaqSyncSchema = v.object({ written: v.number(), unchanged: v.number(), deleted: v.number() });

/** A Postgres bigint count (PostgREST sends it as a number or a numeric string). */
const BigCount = v.union([v.number(), v.pipe(v.string(), v.transform(Number))]);

const ConversationRowSchema = v.object({
  context_id: v.string(),
  created_by_id: v.nullable(v.string()),
  started_at: v.string(),
  last_at: v.string(),
  turns: BigCount,
  routes: BigCount,
  ratings_up: BigCount,
  ratings_down: BigCount,
});

const MessageRowSchema = v.object({
  context_id: v.string(),
  seq: v.number(),
  at: v.string(),
  text: v.nullable(v.string()),
  reply: v.nullable(v.string()),
  rating: v.nullable(v.picklist(CHAT_RATINGS)),
});

/** The discriminating keys of a stored `message`: a call's result, a route's result, an error body. */
const TurnMessageKeys = v.union([
  v.looseObject({ resultType: v.picklist(['complete', 'input_required', 'task']) }),
  v.looseObject({ outcome: v.string() }),
  v.object({ error: v.string(), code: v.string() }),
]);

/**
 * A turn's `message` as `ai_turn_append` stored it (`ChatTurnMessage`), checked by its
 * discriminating keys; the rest is the server's own answer as it was sent.
 */
const TurnMessageSchema = v.custom<ChatTurnMessage>((value) => v.is(TurnMessageKeys, value));

/** A message of the conversation as `recent` reads it. */
const RecentRowSchema = v.object({
  seq: v.number(),
  at: v.string(),
  text: v.nullable(v.string()),
  capability: v.nullable(v.string()),
  message: TurnMessageSchema,
  rating: v.nullable(v.picklist(CHAT_RATINGS)),
});

const TurnRowSchema = v.object({
  context_id: v.string(),
  seq: v.number(),
  at: v.string(),
  kind: v.picklist(['call', 'route']),
  capability: v.nullable(v.string()),
  created_by_id: v.nullable(v.string()),
  actor: v.nullable(v.string()),
  language: v.string(),
  http_status: v.number(),
  result_type: v.nullable(v.picklist(['complete', 'input_required', 'task'])),
  code: v.nullable(v.string()),
  outcome: v.nullable(v.picklist(['clarify', 'offtopic', 'abuse', 'blocked', 'unavailable'])),
  rating: v.nullable(v.picklist(CHAT_RATINGS)),
  text: v.nullable(v.string()),
  reply: v.nullable(v.string()),
  message: v.nullable(TurnMessageSchema),
});

const StatsSchema = v.object({
  conversations: v.number(),
  calls: v.number(),
  routes: v.number(),
  ratingsUp: v.number(),
  ratingsDown: v.number(),
  capabilities: v.array(v.object({ capability: v.string(), calls: v.number(), errors: v.number() })),
  outcomes: v.array(
    v.object({ outcome: v.picklist(['clarify', 'offtopic', 'abuse', 'blocked', 'unavailable']), count: v.number() })
  ),
});

const FaqStoredRowSchema = v.object({
  language: v.string(),
  key: v.string(),
  question: v.string(),
  answer: v.string(),
  permission: v.nullable(v.string()),
  actions: ActionsSchema,
  feeder: v.picklist(AI_FAQ_FEEDERS),
  source: v.nullable(v.string()),
});

const BotRowSchema = v.object({
  draft: BotSettingsSchema,
  published: v.nullable(BotSettingsSchema),
  published_at: v.nullable(v.string()),
});

/** The unique violation SQLSTATE: an editor entry whose identity another feeder holds. */
const UNIQUE_VIOLATION = '23505';

const ReportRowSchema = v.object({
  id: v.string(),
  kind: v.picklist(AI_REPORT_KINDS),
  context_id: v.string(),
  subject: v.nullable(v.string()),
  language: v.string(),
  email: v.nullable(v.string()),
  text: v.string(),
  purchase: v.nullable(v.string()),
  page: v.nullable(v.string()),
  app_version: v.nullable(v.string()),
  report_status: v.picklist(['open', 'replied']),
  created_at: v.string(),
  reply: v.nullable(v.string()),
  replied_at: v.nullable(v.string()),
});

/** A report row as the stores read it. */
function toReport(row: unknown): AIReport {
  const r = v.parse(ReportRowSchema, row);
  return {
    reportId: r.id,
    kind: r.kind,
    contextId: r.context_id,
    sub: r.subject,
    language: r.language,
    email: r.email,
    text: r.text,
    purchase: r.purchase,
    page: r.page,
    appVersion: r.app_version,
    status: r.report_status,
    createdAt: r.created_at,
    reply: r.reply,
    repliedAt: r.replied_at,
  };
}

/** Throws a database error with the operation named (fail loud: the call answers 500). */
function check<T>(what: string, result: { data: T; error: { message: string } | null }): T {
  if (result.error) throw new Error(`[ai] ${what} failed: ${result.error.message}`);
  return result.data;
}

/**
 * The AI stores of one bot on Postgres.
 *
 * @param admin - Supabase client with the service role (the `ai_*` functions refuse any other)
 * @param bot - The bot (`AIDefinition.bot`)
 * @returns The stores
 */
export function createPostgresAIStores(admin: SupabaseClient, bot: string): AIStores {
  const idleSeconds = Math.round(AI_LIMITS.GUEST_CONTEXT_IDLE_MS / 1000);
  /** The bot's draft and published settings (never edited: the defaults as draft). */
  const readSettings = async (): Promise<BotSettingsRecord> => {
    const row = check(
      'reading the bot settings',
      await admin.from(AI_STORAGE.BOTS).select('draft, published, published_at').eq('bot', bot).maybeSingle()
    );
    if (row === null) return { draft: DEFAULT_BOT_SETTINGS, published: null, publishedAt: null };
    const r = v.parse(BotRowSchema, row);
    return { draft: r.draft, published: r.published, publishedAt: r.published_at };
  };
  /** The bot's conversations (of `sub` when given; with a thumbs-down answer when `rating` is `down`), newest first. */
  const readConversations = async (
    page: PageRequest,
    sub: string | null,
    rating?: 'down'
  ): Promise<AIConversation[]> => {
    let query = admin
      .from(AI_STORAGE.CONVERSATIONS)
      .select('context_id, created_by_id, started_at, last_at, turns, routes, ratings_up, ratings_down')
      .eq('bot', bot);
    if (sub !== null) query = query.eq('created_by_id', sub);
    if (rating) query = query.gt('ratings_down', 0);
    if (page.after) query = query.or(keysetFilter('last_at', false, 'lastAt', page.after, 'context_id'));
    const rows = check(
      'reading conversations',
      await query.order('last_at', { ascending: false }).order('context_id').limit(page.limit)
    );
    return (rows ?? []).map((row) => {
      const r = v.parse(ConversationRowSchema, row);
      return {
        contextId: r.context_id,
        sub: r.created_by_id,
        startedAt: r.started_at,
        lastAt: r.last_at,
        turns: r.turns,
        routes: r.routes,
        ratingsUp: r.ratings_up,
        ratingsDown: r.ratings_down,
      };
    });
  };
  return {
    contexts: {
      async open(identity, requested) {
        const id = check(
          'opening a context',
          await admin.rpc(AI_STORAGE.CONTEXT_OPEN, {
            p_bot: bot,
            p_requested: requested,
            p_subject: identity.sub,
            p_idle_seconds: idleSeconds,
          })
        );
        if (typeof id !== 'string') throw new Error('[ai] opening a context returned no id');
        return id;
      },
      async check(contextId, identity) {
        const alive = check(
          'checking a context',
          await admin.rpc(AI_STORAGE.CONTEXT_CHECK, {
            p_bot: bot,
            p_context: contextId,
            p_subject: identity.sub,
            p_idle_seconds: idleSeconds,
          })
        );
        return alive === true;
      },
      async act(contextId, at) {
        check(
          'marking a context acted',
          await admin.from(AI_STORAGE.CONTEXTS).update({ acted_at: at }).eq('id', contextId).eq('bot', bot)
        );
      },
      async continued(sub, opened) {
        /** The bot's contexts of `sub` they acted in. */
        const acted = () =>
          admin
            .from(AI_STORAGE.CONTEXTS)
            .select('id')
            .eq('bot', bot)
            .eq('subject', sub)
            .not('acted_at', 'is', null);
        const own = check('reading the opened context', await acted().eq('id', opened).limit(1));
        if (own?.length) return opened;
        const latest = check(
          'reading the latest conversation',
          await acted().order('acted_at', { ascending: false }).limit(1)
        );
        const id: unknown = latest?.[0]?.id;
        return typeof id === 'string' ? id : opened;
      },
    },
    turns: {
      async append(turn) {
        const seq: unknown = check(
          'logging a turn',
          await admin.rpc(AI_STORAGE.TURN_APPEND, { p_turn: { ...turn, bot } })
        );
        if (typeof seq !== 'number') throw new Error('[ai] logging a turn returned no seq');
        return seq;
      },
      async recent(contextId, limit) {
        if (!UUID.test(contextId)) return [];
        const rows = check(
          'reading a conversation to continue',
          await admin
            .from(AI_STORAGE.TURNS)
            .select('seq, at, text, capability, message, rating')
            .eq('bot', bot)
            .eq('context_id', contextId)
            .not('message', 'is', null)
            .order('seq', { ascending: false })
            .limit(limit)
        );
        return (rows ?? []).reverse().map((row) => v.parse(RecentRowSchema, row));
      },
      async countRoutes(contextId) {
        const { count, error } = await admin
          .from(AI_STORAGE.TURNS)
          .select('id', { count: 'exact', head: true })
          .eq('context_id', contextId)
          .eq('kind', 'route');
        if (error) throw new Error(`[ai] counting routes failed: ${error.message}`);
        return count ?? 0;
      },
      async rate(contextId, seq, value, owner) {
        if (!UUID.test(contextId)) return false;
        // the owner column is an auth user id: any other owner logged no turn
        if (owner !== undefined && !UUID.test(owner)) return false;
        let update = admin
          .from(AI_STORAGE.TURNS)
          .update({ rating: value })
          .eq('bot', bot)
          .eq('context_id', contextId)
          .eq('seq', seq);
        if (owner !== undefined) update = update.eq('created_by_id', owner);
        const rows = check('rating a turn', await update.select('id'));
        return rows?.length === 1;
      },
      async history(sub, limit) {
        // the owner column is an auth user id: any other sub owns no conversation
        if (!UUID.test(sub)) return [];
        const summaries = await readConversations({ limit, after: null }, sub);
        if (summaries.length === 0) return [];
        const rows = check(
          'reading past conversations',
          await admin
            .from(AI_STORAGE.TURNS)
            .select('context_id, seq, at, text, reply, rating')
            .eq('bot', bot)
            .eq('created_by_id', sub)
            .in('context_id', summaries.map((c) => c.contextId))
            .or('text.not.is.null,reply.not.is.null')
            .order('seq', { ascending: true })
        );
        const messages = (rows ?? []).map((row) => v.parse(MessageRowSchema, row));
        return summaries.map(({ contextId, startedAt, lastAt }) => ({
          contextId,
          startedAt,
          lastAt,
          messages: messages
            .filter((m) => m.context_id === contextId)
            .map(({ at, seq, text, reply, rating }) => ({ at, seq, text, reply, rating })),
        }));
      },
      conversations: (page, rating) => readConversations(page, null, rating),
      async conversation(contextId, page): Promise<AITurnRow[]> {
        if (!UUID.test(contextId)) return [];
        let query = admin
          .from(AI_STORAGE.TURNS)
          .select(
            'context_id, seq, at, kind, capability, created_by_id, actor, language, http_status, result_type, code, outcome, rating, text, reply, message'
          )
          .eq('bot', bot)
          .eq('context_id', contextId);
        if (page.after) query = query.or(keysetFilter('seq', true, 'seq', page.after, 'seq'));
        const rows = check('reading a conversation', await query.order('seq', { ascending: true }).limit(page.limit));
        return (rows ?? []).map((row) => {
          const t = v.parse(TurnRowSchema, row);
          return {
            contextId: t.context_id,
            seq: t.seq,
            at: t.at,
            kind: t.kind,
            capability: t.capability,
            sub: t.created_by_id,
            actor: t.actor,
            language: t.language,
            status: t.http_status,
            resultType: t.result_type,
            code: t.code,
            ...(t.outcome ? { outcome: t.outcome } : {}),
            rating: t.rating,
            text: t.text,
            reply: t.reply,
            message: t.message,
          };
        });
      },
      async stats(since) {
        const result: unknown = check(
          'counting the turns',
          await admin.rpc(AI_STORAGE.TURN_STATS, { p_bot: bot, p_since: since })
        );
        return v.parse(StatsSchema, result);
      },
    },
    idempotency: postgresIdempotencyKeys(admin),
    tasks: {
      async create(task) {
        const row = check(
          'creating a task',
          await admin
            .from(AI_STORAGE.TASKS)
            .insert({
              bot,
              capability: task.capability,
              context_id: task.contextId,
              requester: task.requester,
              input: task.input,
              language: task.language,
              task_status: 'working',
              created_at: task.createdAt,
              expires_at: task.expiresAt,
            })
            .select('id')
            .single()
        );
        return (row as { id: string }).id;
      },
      async get(taskId): Promise<AITask | null> {
        if (!UUID.test(taskId)) return null;
        const row = check(
          'reading a task',
          await admin.from(AI_STORAGE.TASKS).select('*').eq('id', taskId).eq('bot', bot).maybeSingle()
        );
        return row === null ? null : toTask(row);
      },
      async pending(at, page) {
        let query = admin
          .from(AI_STORAGE.TASKS)
          .select('*')
          .eq('bot', bot)
          .eq('task_status', 'working')
          .gt('expires_at', at);
        if (page.after) query = query.or(keysetFilter('created_at', false, 'createdAt', page.after));
        const rows = check(
          'reading pending tasks',
          await query.order('created_at', { ascending: false }).order('id').limit(page.limit)
        );
        return (rows ?? []).map(toTask);
      },
      async transition(taskId, from, to) {
        if (!UUID.test(taskId)) return false;
        const rows = check(
          'moving a task',
          await admin
            .from(AI_STORAGE.TASKS)
            .update({ task_status: to })
            .eq('id', taskId)
            .eq('bot', bot)
            .eq('task_status', from)
            .select('id')
        );
        return rows?.length === 1;
      },
    },
    faq: {
      async read(language, permissions, key): Promise<FaqEntry[]> {
        const rows: unknown = check(
          'reading faq entries',
          await admin.rpc(AI_STORAGE.FAQ_READ, {
            p_bot: bot,
            p_language: language,
            p_permissions: permissions,
            p_key: key ?? null,
            p_limit: AI_FAQ.ENTRIES_MAX + 1,
          })
        );
        return v.parse(v.array(FaqRowSchema), rows ?? []);
      },
      async sync(feeder, rows) {
        const result: unknown = check(
          'syncing faq entries',
          await admin.rpc(AI_STORAGE.FAQ_SYNC, { p_bot: bot, p_feeder: feeder, p_rows: rows })
        );
        return v.parse(FaqSyncSchema, result);
      },
      async list(language, page) {
        let query = admin
          .from(AI_STORAGE.FAQ)
          .select('language, key, question, answer, permission, actions, feeder, source')
          .eq('bot', bot);
        if (language !== null) query = query.eq('language', language);
        if (page.after) query = query.or(keysetFilter('language', true, 'language', page.after, 'key'));
        const rows = check('listing faq entries', await query.order('language').order('key').limit(page.limit));
        return v.parse(v.array(FaqStoredRowSchema), rows ?? []);
      },
      async save(row) {
        const values = {
          question: row.question,
          answer: row.answer,
          permission: row.permission,
          actions: row.actions,
        };
        const updated = check(
          'saving a faq entry',
          await admin
            .from(AI_STORAGE.FAQ)
            .update(values)
            .eq('bot', bot)
            .eq('language', row.language)
            .eq('key', row.key)
            .eq('feeder', 'editor')
            .select('id')
        );
        if (updated?.length === 1) return true;
        // no editor entry of that identity: a new one, refused by the identity index when
        // another feeder holds it
        const { error } = await admin
          .from(AI_STORAGE.FAQ)
          .insert({ bot, feeder: 'editor', language: row.language, key: row.key, ...values });
        if (error?.code === UNIQUE_VIOLATION) return false;
        if (error) throw new Error(`[ai] saving a faq entry failed: ${error.message}`);
        return true;
      },
      async remove(language, key) {
        const rows = check(
          'deleting a faq entry',
          await admin
            .from(AI_STORAGE.FAQ)
            .delete()
            .eq('bot', bot)
            .eq('language', language)
            .eq('key', key)
            .eq('feeder', 'editor')
            .select('id')
        );
        return rows?.length === 1;
      },
    },
    reports: {
      async create(report) {
        const row = check(
          'filing a report',
          await admin
            .from(AI_STORAGE.REPORTS)
            .insert({
              bot,
              kind: report.kind,
              context_id: report.contextId,
              subject: report.sub,
              language: report.language,
              email: report.email,
              text: report.text,
              purchase: report.purchase,
              page: report.page,
              app_version: report.appVersion,
              report_status: 'open',
              created_at: report.createdAt,
            })
            .select('*')
            .single()
        );
        return toReport(row);
      },
      async get(reportId) {
        if (!UUID.test(reportId)) return null;
        const row = check(
          'reading a report',
          await admin.from(AI_STORAGE.REPORTS).select('*').eq('id', reportId).eq('bot', bot).maybeSingle()
        );
        return row === null ? null : toReport(row);
      },
      async reply(reportId, text, at) {
        if (!UUID.test(reportId)) return false;
        const rows = check(
          'recording a reply',
          await admin
            .from(AI_STORAGE.REPORTS)
            .update({ reply: text, replied_at: at, report_status: 'replied' })
            .eq('id', reportId)
            .eq('bot', bot)
            .select('id')
        );
        return rows?.length === 1;
      },
      async list(status, page) {
        let query = admin.from(AI_STORAGE.REPORTS).select('*').eq('bot', bot);
        if (status !== null) query = query.eq('report_status', status);
        if (page.after) query = query.or(keysetFilter('created_at', false, 'createdAt', page.after));
        const rows = check(
          'listing reports',
          await query.order('created_at', { ascending: false }).order('id').limit(page.limit)
        );
        return (rows ?? []).map(toReport);
      },
    },
    settings: {
      async published(name): Promise<BotSettings> {
        const row = check(
          'reading the bot settings',
          await admin.from(AI_STORAGE.BOTS).select('published').eq('bot', name).maybeSingle()
        );
        const published = (row as { published: unknown } | null)?.published;
        return published === null || published === undefined
          ? DEFAULT_BOT_SETTINGS
          : v.parse(BotSettingsSchema, published);
      },
      read: readSettings,
      async saveDraft(draft) {
        check(
          'saving the bot draft',
          await admin.from(AI_STORAGE.BOTS).upsert({ bot, draft }, { onConflict: 'bot' })
        );
      },
      async publish(at) {
        const { draft } = await readSettings();
        const rows = check(
          'publishing the bot settings',
          await admin
            .from(AI_STORAGE.BOTS)
            .update({ published: draft, published_at: at })
            .eq('bot', bot)
            .select('id')
        );
        // never edited: the defaults are the draft published
        if (rows?.length !== 1)
          check(
            'publishing the bot settings',
            await admin.from(AI_STORAGE.BOTS).insert({ bot, draft, published: draft, published_at: at })
          );
      },
    },
  };
}
