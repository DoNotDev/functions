/**
 * @fileoverview The AI stores on Postgres (Supabase adapter)
 * @description `AIStores` over the `ai_*` tables of `@donotdev/ai/entities` (`AI_STORAGE`), with
 * the service-role client (the server's writes; the app's admins read and edit some rows through
 * the generated CRUD, never through these stores). Every rule that must be atomic runs in one SQL
 * statement or one guarded SQL function: context open (resume, adoption, new) and check, turn
 * numbering (with the context's last act), idempotency keys (the framework's `idempotency`
 * table, `shared/idempotency/postgres.ts`), task transitions (compare-and-set
 * `UPDATE … WHERE task_status = <from>`), faq reads of the live entries filtered on the caller's
 * permissions in SQL, the crawl's atomic sync (`ai_faq_read`, `ai_faq_sync`), the turn counts
 * (`ai_turn_stats`, `ai_turn_unanswered`), an unanswered question flagged handled on its turns
 * (`ai_turn_unanswered_handled`) and the publish with its version (`ai_bot_publish`). An admin's
 * test turn (`AITurn.test`) is logged like any turn and left out of the counts and History (the
 * SQL functions, the conversations view and the History read).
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
  AI_REPORT_STATUSES,
  AI_ROUTER_OUTCOMES,
  AI_STORAGE,
  AI_TASK_STATUSES,
  CHAT_RATINGS,
  DEFAULT_BOT_SETTINGS,
  DEFAULT_PRIVATE_UPLOAD_BUCKET,
  HIDDEN_STATUSES,
  PrivateFileAssetSchema,
  UUID_PATTERN,
} from '@donotdev/core/server';
import { keysetFilter } from '@donotdev/supabase/server';

import { BotSettingsSchema, ChatTurnMessageSchema } from '../../shared/ai/admin/schemas.js';
import type {
  AIConversation,
  AIReport,
  AIStores,
  AITask,
  BotSettings,
  BotSettingsRecord,
  FaqEntry,
} from '../../shared/ai/capabilities/stores.js';
import { sha256Base64Url } from '../../shared/ai/capabilities/files.js';
import type { PageRequest } from '../../shared/ai/capabilities/paging.js';
import { DoNotDevError } from '../../shared/errorHandling.js';
import type { IdempotencyKeys, IdempotencyScope } from '../../shared/idempotency/index.js';
import { postgresIdempotencyKeys } from '../../shared/idempotency/postgres.js';

const UUID = new RegExp(UUID_PATTERN);

const TASK_STATUS = v.picklist(AI_TASK_STATUSES);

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

type MessageRow = v.InferOutput<typeof MessageRowSchema>;

/** Messages read per request of a history. */
const HISTORY_PAGE = 1000;

/** A message of the conversation as `recent` reads it. */
const RecentRowSchema = v.object({
  seq: v.number(),
  at: v.string(),
  text: v.nullable(v.string()),
  capability: v.nullable(v.string()),
  message: ChatTurnMessageSchema,
  rating: v.nullable(v.picklist(CHAT_RATINGS)),
});

const StatsSchema = v.object({
  conversations: v.number(),
  calls: v.number(),
  routes: v.number(),
  errors: v.number(),
  ratingsUp: v.number(),
  ratingsDown: v.number(),
  capabilities: v.array(v.object({ capability: v.string(), calls: v.number(), errors: v.number() })),
  outcomes: v.array(
    v.object({ outcome: v.picklist(AI_ROUTER_OUTCOMES), count: v.number() })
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

const UnansweredSchema = v.array(
  v.object({ text: v.string(), count: v.number(), lastAt: v.string(), contextId: v.string(), language: v.string() })
);

/** How many turns `ai_turn_unanswered_handled` flagged (an SQL integer). */
const HandledCountSchema = v.pipe(v.number(), v.integer(), v.minValue(0));

const VersionRecordRowSchema = v.object({
  id: v.string(),
  note: v.string(),
  author: v.nullable(v.string()),
  published_at: v.string(),
  settings: BotSettingsSchema,
});

/** The CRUD statuses the bot never serves (`HIDDEN_STATUSES`), as a PostgREST `in` list. */
const HIDDEN_LIST = `(${HIDDEN_STATUSES.join(',')})`;

const BotRowSchema = v.object({
  draft: BotSettingsSchema,
  published: v.nullable(BotSettingsSchema),
  published_at: v.nullable(v.string()),
});

const ReportRowSchema = v.object({
  id: v.string(),
  kind: v.picklist(AI_REPORT_KINDS),
  context_id: v.string(),
  subject: v.nullable(v.string()),
  language: v.string(),
  email: v.nullable(v.string()),
  text: v.string(),
  purchase: v.nullable(v.string()),
  purchase_title: v.nullable(v.string()),
  items: v.nullable(v.string()),
  reason: v.nullable(v.string()),
  photos: v.nullable(v.array(PrivateFileAssetSchema)),
  page: v.nullable(v.string()),
  app_version: v.nullable(v.string()),
  report_status: v.picklist(AI_REPORT_STATUSES),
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
    purchaseTitle: r.purchase_title,
    items: r.items,
    reason: r.reason,
    photos: (r.photos ?? []).map(({ mimeType, uploadedAt, ...file }) => ({
      ...file,
      ...(mimeType ? { mimeType } : {}),
      ...(uploadedAt ? { uploadedAt } : {}),
    })),
    page: r.page,
    appVersion: r.app_version,
    status: r.report_status,
    createdAt: r.created_at,
    reply: r.reply,
    repliedAt: r.replied_at,
  };
}

/**
 * Whether a storage error says no object is at the path (`StorageApiError`: the HTTP status, or
 * the API's own `statusCode` when it answers 400).
 */
function isNotFound(error: { message: string }): boolean {
  const { status, statusCode } = error as { status?: unknown; statusCode?: unknown };
  return status === 404 || statusCode === '404';
}

/** Throws a database error with the operation named (fail loud: the call answers 500). */
function check<T>(what: string, result: { data: T; error: { message: string } | null }): T {
  if (result.error) throw new DoNotDevError(`[ai] ${what} failed: ${result.error.message}`, 'internal');
  return result.data;
}

/** The framework's idempotency keys, one namespace per bot: a key used on one bot is free on another. */
function botIdempotencyKeys(admin: SupabaseClient, bot: string): IdempotencyKeys {
  const keys = postgresIdempotencyKeys(admin);
  const ofBot = (scope: IdempotencyScope): IdempotencyScope => ({ ...scope, operation: `${bot}/${scope.operation}` });
  return {
    begin: (scope, fingerprint, retentionMs) => keys.begin(ofBot(scope), fingerprint, retentionMs),
    finish: (scope, owner, response) => keys.finish(ofBot(scope), owner, response),
    release: (scope, owner) => keys.release(ofBot(scope), owner),
  };
}

/**
 * The AI stores of one bot on Postgres.
 *
 * @param admin - Supabase client with the service role (the `ai_*` functions refuse any other)
 * @param bot - The bot (`AIDefinition.bot`)
 * @returns The stores
 */
export function createPostgresAIStores(admin: SupabaseClient, bot: string): AIStores {
  /** The private uploads bucket: a call's files (`FileStore`, `files.ts`). */
  const uploads = () => admin.storage.from(DEFAULT_PRIVATE_UPLOAD_BUCKET);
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
  /** The account's conversations of the bot, newest first (`history`). */
  const readConversations = async (page: PageRequest, sub: string): Promise<AIConversation[]> => {
    let query = admin
      .from(AI_STORAGE.CONVERSATIONS)
      .select('context_id, created_by_id, started_at, last_at, turns, routes, ratings_up, ratings_down')
      .eq('bot', bot)
      .eq('created_by_id', sub);
    if (page.after) query = query.or(
        keysetFilter(
          [
            { column: 'last_at', key: 'lastAt', ascending: false },
            { column: 'context_id', ascending: true },
          ],
          page.after,
          'context_id'
        )
      );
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
        if (error) throw new DoNotDevError(`[ai] counting routes failed: ${error.message}`, 'internal');
        return count ?? 0;
      },
      async rate(contextId, seq, value, owner) {
        if (!UUID.test(contextId)) return false;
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
        if (!UUID.test(sub)) return [];
        const summaries = await readConversations({ limit, after: null }, sub);
        if (summaries.length === 0) return [];
        const contextIds = summaries.map((c) => c.contextId);
        const messages: MessageRow[] = [];
        // why: the data API cuts a response at its own row cap, unknown here: read on until all counted rows are in
        for (let total = Infinity; messages.length < total; ) {
          const page = await admin
            .from(AI_STORAGE.TURNS)
            .select('context_id, seq, at, text, reply, rating', { count: 'exact' })
            .eq('bot', bot)
            .eq('created_by_id', sub)
            .in('context_id', contextIds)
            .not('test', 'is', true)
            .or('text.not.is.null,reply.not.is.null')
            .order('context_id', { ascending: true })
            .order('seq', { ascending: true })
            .range(messages.length, messages.length + HISTORY_PAGE - 1);
          const rows = check('reading past conversations', page) ?? [];
          if (rows.length === 0) break;
          messages.push(...rows.map((row) => v.parse(MessageRowSchema, row)));
          total = page.count ?? messages.length;
        }
        return summaries.map(({ contextId, startedAt, lastAt }) => ({
          contextId,
          startedAt,
          lastAt,
          messages: messages
            .filter((m) => m.context_id === contextId)
            .map(({ at, seq, text, reply, rating }) => ({ at, seq, text, reply, rating })),
        }));
      },
      async stats(since, until) {
        const result: unknown = check(
          'counting the turns',
          await admin.rpc(AI_STORAGE.TURN_STATS, { p_bot: bot, p_since: since, p_until: until })
        );
        return v.parse(StatsSchema, result);
      },
      async unanswered(since, until, limit) {
        const result: unknown = check(
          'grouping the unanswered texts',
          await admin.rpc(AI_STORAGE.TURN_UNANSWERED, {
            p_bot: bot,
            p_since: since,
            p_until: until,
            p_limit: limit,
          })
        );
        return v.parse(UnansweredSchema, result);
      },
      async markHandled(text, language) {
        const marked: unknown = check(
          'flagging an unanswered question handled',
          await admin.rpc(AI_STORAGE.TURN_UNANSWERED_HANDLED, { p_bot: bot, p_text: text, p_language: language })
        );
        return v.parse(HandledCountSchema, marked);
      },
    },
    idempotency: botIdempotencyKeys(admin, bot),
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
      async list({ language, key }, page) {
        let query = admin
          .from(AI_STORAGE.FAQ)
          .select('language, key, question, answer, permission, actions, feeder, source')
          .eq('bot', bot)
          .not('status', 'in', HIDDEN_LIST);
        if (language !== null) query = query.eq('language', language);
        if (key !== null) query = query.eq('key', key);
        if (page.after) query = query.or(
            keysetFilter(
              [
                { column: 'language', ascending: true },
                { column: 'key', ascending: true },
              ],
              page.after,
              'key'
            )
          );
        const rows = check('listing faq entries', await query.order('language').order('key').limit(page.limit));
        return v.parse(v.array(FaqStoredRowSchema), rows ?? []);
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
              purchase_title: report.purchaseTitle,
              items: report.items,
              reason: report.reason,
              photos: report.photos,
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
      async openCount() {
        const { count, error } = await admin
          .from(AI_STORAGE.REPORTS)
          .select('id', { count: 'exact', head: true })
          .eq('bot', bot)
          .eq('report_status', 'open');
        if (error) throw new DoNotDevError(`[ai] counting open reports failed: ${error.message}`, 'internal');
        if (count === null) throw new Error('[ai] counting open reports returned no count');
        return count;
      },
    },
    files: {
      async signUpload(path) {
        const { data, error } = await uploads().createSignedUploadUrl(path);
        if (error) throw new DoNotDevError(`[ai] signing an upload failed: ${error.message}`, 'internal');
        return data.signedUrl;
      },
      async stat(path) {
        const { data, error } = await uploads().info(path);
        if (error) {
          if (isNotFound(error)) return null;
          throw new DoNotDevError(`[ai] reading an upload failed: ${error.message}`, 'internal');
        }
        if (typeof data.size !== 'number' || typeof data.contentType !== 'string')
          throw new Error('[ai] reading an upload returned no size or type');
        return { size: data.size, mimeType: data.contentType };
      },
      async sha256(path) {
        const { data, error } = await uploads().download(path);
        if (error) {
          if (isNotFound(error)) return null;
          throw new DoNotDevError(`[ai] reading an upload failed: ${error.message}`, 'internal');
        }
        return sha256Base64Url(new Uint8Array(await data.arrayBuffer()));
      },
      async remove(paths) {
        const { error } = await uploads().remove([...paths]);
        if (error) throw new DoNotDevError(`[ai] removing an upload failed: ${error.message}`, 'internal');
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
        const rows = check(
          'saving the bot draft',
          await admin.from(AI_STORAGE.BOTS).update({ draft }).eq('bot', bot).select('id')
        );
        if (rows?.length !== 1)
          check('saving the bot draft', await admin.from(AI_STORAGE.BOTS).insert({ bot, draft }));
      },
      async publish({ settings, note, author, at }) {
        const id: unknown = check(
          'publishing the bot settings',
          await admin.rpc(AI_STORAGE.BOT_PUBLISH, {
            p_bot: bot,
            p_settings: settings,
            p_note: note,
            p_author: author,
            p_at: at,
          })
        );
        if (typeof id !== 'string') throw new Error('[ai] publishing the bot settings returned no version');
        return id;
      },
      async version(versionId) {
        if (!UUID.test(versionId)) return null;
        const row = check(
          'reading a bot version',
          await admin
            .from(AI_STORAGE.BOT_VERSIONS)
            .select('id, note, author, published_at, settings')
            .eq('bot', bot)
            .eq('id', versionId)
            .maybeSingle()
        );
        if (row === null) return null;
        const r = v.parse(VersionRecordRowSchema, row);
        return {
          versionId: r.id,
          note: r.note,
          author: r.author,
          publishedAt: r.published_at,
          settings: r.settings,
        };
      },
    },
  };
}
