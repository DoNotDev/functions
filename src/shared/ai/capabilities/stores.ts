// packages/functions/src/shared/ai/capabilities/stores.ts

/**
 * @fileoverview Durable state of the AI capabilities: store interfaces and in-memory stores
 * @description Capability handlers hold no session: every piece of durable state lives behind an
 * explicit handle in these stores. Contexts (the conversation handle `list` issues, checked
 * against the caller on every call; a guest's expires after 30 idle minutes; the one a signed-in
 * caller continues), turns (the log with what the server sent back, its ratings, the owner's past
 * and current conversations), idempotency keys (the framework's, `shared/idempotency`),
 * approval tasks, faq entries (filtered by permission in the store),
 * reports and the bot's published settings. Each adapter brings its durable stores; the in-memory ones here
 * serve tests and follow the same rules.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import { AI_FAQ, AI_LIMITS } from '@donotdev/core/server';
import type {
  Action,
  AIFaqFeeder,
  AIReportKind,
  CallerIdentity,
  CapabilityResult,
  ChatRating,
  ChatTurn,
  ChatTurnMessage,
  RouterOutcome,
  TaskStatus,
} from '@donotdev/core/server';

import { cursorValue } from '../../crud/cursor.js';
import { memoryIdempotencyKeys } from '../../idempotency/index.js';
import type { IdempotencyKeys } from '../../idempotency/index.js';
import type { PageRequest } from './paging.js';
import type { MessagesByLanguage } from './translate.js';

/** One logged exchange (server-written; the owner reads it): a capability call or a routed typed text. */
export interface AITurn {
  contextId: string;
  at: string;
  kind: 'call' | 'route';
  /** The capability called or routed to; null for a router outcome. */
  capability: string | null;
  sub: string | null;
  /** The agent acting for `sub` (`act.sub`), logged as the actor. */
  actor: string | null;
  language: string;
  /** HTTP status answered (200 for routes). */
  status: number;
  resultType: CapabilityResult['resultType'] | null;
  code: string | null;
  /** Route: the router outcome when no capability was picked. */
  outcome?: RouterOutcome;
  /** What the visitor said: the typed text (route; a call's `message` fill) or the pressed button's label (`label` fill). */
  text: string | null;
  /** What the bot answered in words: the router's reply, or the result's `structuredContent.text`. */
  reply: string | null;
  /**
   * What the server sent back, as sent (without `_meta`): a message of the conversation, so the
   * visitor acted (the context's `actedAt` moves). Null for the widget's own calls (a rating,
   * reading History): no message, no act.
   */
  message: ChatTurnMessage | null;
}

/** A logged turn as an admin reads it (`conversation`): the turn, its number and rating. */
export interface AITurnRow extends AITurn {
  seq: number;
  rating: ChatRating | null;
}

/** An approval task: a manual-approval capability's validated input, waiting for an approver. */
export interface AITask {
  taskId: string;
  capability: string;
  contextId: string;
  requester: CallerIdentity;
  input: unknown;
  language: string;
  status: TaskStatus;
  createdAt: string;
  /** Past this, the task reads as `failed` (expired). */
  expiresAt: string;
}

/**
 * Approval tasks. Status changes are compare-and-set (`transition`): two approvers pressing at
 * once, or an approval racing the expiry, move a task once; the loser sees `false`.
 */
export interface TaskStore {
  /** Stores a new `working` task, returns its id. */
  create(task: Omit<AITask, 'taskId' | 'status'>): Promise<string>;
  /** The task as stored (expiry is applied by `readTask`, tasks.ts). */
  get(taskId: string): Promise<AITask | null>;
  /** The `working` tasks not yet expired at `now`, newest first (`createdAt`, then `taskId`), one page. */
  pending(now: string, page: PageRequest): Promise<readonly AITask[]>;
  /** Moves the task from `from` to `to`; false when it was not in `from` (or does not exist). */
  transition(taskId: string, from: TaskStatus, to: TaskStatus): Promise<boolean>;
}

/** One conversation as an admin lists it: its context, owner, size and the ratings of its answers. */
export interface AIConversation {
  contextId: string;
  /** The account; null for a guest's. */
  sub: string | null;
  startedAt: string;
  lastAt: string;
  turns: number;
  routes: number;
  ratingsUp: number;
  ratingsDown: number;
}

/** One exchange of a past conversation as its owner reads it (`history`): its turn and rating. */
export interface AIMessage {
  at: string;
  seq: number;
  text: string | null;
  reply: string | null;
  rating: ChatRating | null;
}

/** One of the caller's past conversations (`history`): its exchanges, oldest first. */
export interface AIPastConversation {
  contextId: string;
  startedAt: string;
  lastAt: string;
  messages: readonly AIMessage[];
}

/** The turn log of a period, counted (`stats`). */
export interface AIStats {
  conversations: number;
  calls: number;
  routes: number;
  ratingsUp: number;
  ratingsDown: number;
  /** Calls per capability, with those that did not answer 200. */
  capabilities: readonly { capability: string; calls: number; errors: number }[];
  /** Routes per router outcome (a typed text no capability took). */
  outcomes: readonly { outcome: RouterOutcome; count: number }[];
}

/** A faq entry as a caller reads it: the answer and the follow-up actions (filtered by `when` on the way out). */
export interface FaqEntry {
  key: string;
  question: string;
  answer: string;
  actions: readonly Action[];
}

/** Whether a caller holding `permissions` may read an entry of `permission` (null: everyone). One rule for stored and live entries. */
export const faqReadable = (permission: string | null, permissions: readonly string[]): boolean =>
  permission === null || permissions.includes(permission);

/** A faq entry as the crawl (`faqSync`) writes it. `hash` covers everything but the identity (language, key). */
export interface FaqRow extends FaqEntry {
  language: string;
  /** The permission a caller must hold to read it (`can:<permission>`); null: everyone. */
  permission: string | null;
  /** Where it was read (the crawled page URL); null for the editor's entries. */
  source: string | null;
  hash: string;
}

/** A stored faq entry as an admin reads it: the row and who wrote it. */
export interface FaqStoredRow extends Omit<FaqRow, 'hash'> {
  feeder: AIFaqFeeder;
}

/** A faq entry the editor writes (`faqEntrySave`). */
export type FaqEditorRow = Omit<FaqRow, 'source' | 'hash'>;

/** What one `faqSync` feeder run did. */
export interface FaqSyncResult {
  written: number;
  unchanged: number;
  deleted: number;
}

/**
 * Faq entries. Reads filter on the caller's permissions IN the store (SQL for Postgres): a row the
 * caller may not read never leaves the database.
 */
export interface FaqStore {
  /**
   * The entries of `language` whose permission is null or one of `permissions`, at most
   * `AI_FAQ.ENTRIES_MAX + 1` (the caller fails loud above the max); `key` narrows to one entry.
   */
  read(
    language: string,
    permissions: readonly string[],
    key?: string
  ): Promise<readonly FaqEntry[]>;
  /**
   * Replaces the crawl's whole set atomically: new rows inserted, rows whose hash changed
   * updated, the rest left, the crawl's rows missing from `rows` deleted. Throws when a row's
   * identity (language, key) belongs to another feeder.
   */
  sync(feeder: 'crawl', rows: readonly FaqRow[]): Promise<FaqSyncResult>;
  /** Every entry (of `language` when given), by language then key, one page. */
  list(language: string | null, page: PageRequest): Promise<readonly FaqStoredRow[]>;
  /** Creates or replaces an editor entry; false when its identity (language, key) is another feeder's. */
  save(row: FaqEditorRow): Promise<boolean>;
  /** Deletes an editor entry; false when there is no editor entry of that identity. */
  remove(language: string, key: string): Promise<boolean>;
}

/** A report (contact form, problem, bug) as stored: who sent it, about what, and the reply. */
export interface AIReport {
  reportId: string;
  kind: AIReportKind;
  contextId: string;
  /** The account; null for a guest. */
  sub: string | null;
  language: string;
  email: string | null;
  text: string;
  /** The purchase it is about (`problem`), as the app's `purchases` / `findGuestOrder` named it. */
  purchase: string | null;
  page: string | null;
  appVersion: string | null;
  status: 'open' | 'replied';
  createdAt: string;
  reply: string | null;
  repliedAt: string | null;
}

/** What a built-in gives to store a new report. */
export type AIReportInput = Omit<AIReport, 'reportId' | 'status' | 'reply' | 'repliedAt'>;

/** Reports of the bot (written by the built-ins, replied through `reportReply`). */
export interface ReportStore {
  create(report: AIReportInput): Promise<AIReport>;
  get(reportId: string): Promise<AIReport | null>;
  /** Records a reply; false when the report does not exist. */
  reply(reportId: string, text: string, at: string): Promise<boolean>;
  /** The reports (in `status` when given), newest first (`createdAt`, then `reportId`), one page. */
  list(status: AIReport['status'] | null, page: PageRequest): Promise<readonly AIReport[]>;
}

/** Approval mode of a capability, per tenant: `manual` returns a task instead of running. */
export type ApprovalMode = 'auto' | 'manual';

/** A bot's published settings (the editor's last publish). */
export interface BotSettings {
  /** Capabilities the editor turned off: called, they answer 403 like a false `when`. */
  disabled: readonly string[];
  /** Approval mode per capability (absent = `auto`). */
  approval: Readonly<Record<string, ApprovalMode>>;
  /** Text overrides per language, the last text layer. */
  texts: MessagesByLanguage;
  /** Days the turns (the conversations' texts) are kept; null: kept until deleted. Purged daily in SQL. */
  retentionDays: number | null;
}

/** A bot's settings as the editor sees them: the draft it edits and the published ones. */
export interface BotSettingsRecord {
  draft: BotSettings;
  /** Null until the first publish. */
  published: BotSettings | null;
  publishedAt: string | null;
}

/** Every store the capability endpoints use. */
export interface AIStores {
  contexts: {
    /**
     * The context for this caller: `requested` when it is the caller's and alive, or a guest
     * context a signed-in caller adopts; otherwise a new one.
     */
    open(identity: CallerIdentity, requested: string | null): Promise<string>;
    /** Whether the context belongs to the caller and is alive (touches a guest's idle clock). */
    check(contextId: string, identity: CallerIdentity): Promise<boolean>;
    /** « New »: the visitor acted in the context at `at` (`ListRequest.restart`). */
    act(contextId: string, at: string): Promise<void>;
    /**
     * The conversation a signed-in caller continues: `opened` (theirs, from `open`) when they
     * acted in it, else their latest context they acted in, else `opened`. Never another
     * caller's.
     */
    continued(sub: string, opened: string): Promise<string>;
  };
  turns: {
    /**
     * Logs a turn; returns its `seq`, the context's next number (1, 2, 3…). A turn with a
     * `message` marks the context acted.
     */
    append(turn: AITurn): Promise<number>;
    /**
     * The context's last `limit` messages of the conversation (turns with a `message`), oldest
     * first: what `ai/list` returns to continue it.
     */
    recent(contextId: string, limit: number): Promise<readonly ChatTurn[]>;
    countRoutes(contextId: string): Promise<number>;
    /**
     * Sets (null: clears) the rating of turn `seq` of the context; false when there is no such
     * turn. With `owner`: only a turn that account logged (a past conversation rated from History).
     */
    rate(
      contextId: string,
      seq: number,
      value: ChatRating | null,
      owner?: string
    ): Promise<boolean>;
    /** The account's conversations with their exchanges, newest first, at most `limit`. */
    history(sub: string, limit: number): Promise<readonly AIPastConversation[]>;
    /**
     * Every conversation of the bot, newest first (`lastAt`, then `contextId`), one page; with
     * `rating: 'down'`, only those with a thumbs-down answer.
     */
    conversations(page: PageRequest, rating?: 'down'): Promise<readonly AIConversation[]>;
    /** The turns of one context, in order (`seq`), one page; empty when it is not the bot's. */
    conversation(contextId: string, page: PageRequest): Promise<readonly AITurnRow[]>;
    /** The turn log since `since`, counted. */
    stats(since: string): Promise<AIStats>;
  };
  /** The framework's idempotency keys (`shared/idempotency`), the same store CRUD writes use. */
  idempotency: IdempotencyKeys;
  tasks: TaskStore;
  faq: FaqStore;
  reports: ReportStore;
  /** This bot's settings (`published` names the bot; the others are the store's own bot). */
  settings: {
    published(bot: string): Promise<BotSettings>;
    /** The draft and the published settings (a bot never edited: the defaults as draft). */
    read(): Promise<BotSettingsRecord>;
    /** Replaces the draft. */
    saveDraft(draft: BotSettings): Promise<void>;
    /** Publishes the draft as it is, at `at`. */
    publish(at: string): Promise<void>;
  };
}

/** The settings of a bot never published: everything on, automatic approval, no overrides. */
export const DEFAULT_BOT_SETTINGS: BotSettings = {
  disabled: [],
  approval: {},
  texts: {},
  retentionDays: null,
};

/** In-memory stores plus what tests inspect. */
export interface MemoryAIStores extends AIStores {
  /** Every appended turn, in order. */
  readonly log: AITurn[];
  /** Ratings by `<contextId>#<seq>`. */
  readonly ratings: Map<string, ChatRating>;
  /** Every stored faq row, with its feeder. */
  readonly faqRows: (FaqRow & { feeder: 'editor' | 'crawl' })[];
  /** Every stored report. */
  readonly reportRows: AIReport[];
}

/** A sort key: the order field's value, then the row id. */
type RowKey = readonly [string | number, string];

const compare = (a: string | number, b: string | number) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * One page of rows, by the keyset rule of the Postgres stores (`keysetFilter`): ordered by
 * `key` (its value ascending or not, then the id ascending), after `page.after`, `page.limit` rows.
 */
function pageOf<T>(rows: readonly T[], page: PageRequest, field: string, key: (row: T) => RowKey, ascending: boolean): T[] {
  const order = (a: RowKey, b: RowKey) => (ascending ? 1 : -1) * compare(a[0], b[0]) || compare(a[1], b[1]);
  const after = page.after;
  const from: RowKey | null = after && [cursorValue(after, field), after.id];
  return [...rows]
    .sort((a, b) => order(key(a), key(b)))
    .filter((row) => from === null || order(key(row), from) > 0)
    .slice(0, page.limit);
}

/**
 * In-memory {@link AIStores} with the same rules as an adapter's durable ones (tests, local tools).
 *
 * @param options - Clock, published settings, id generator
 * @returns The stores
 */
export function createMemoryAIStores(options?: {
  now?: () => Date;
  settings?: BotSettings;
  uuid?: () => string;
}): MemoryAIStores {
  const now = options?.now ?? (() => new Date());
  const uuid = options?.uuid ?? (() => crypto.randomUUID());
  /** `acted`: the order of the visitor's last act in it (0: only opened). */
  const contexts = new Map<string, { sub: string | null; seenAt: number; acted: number }>();
  let acts = 0;
  const tasks = new Map<string, AITask>();
  const log: AITurn[] = [];
  const ratings = new Map<string, ChatRating>();
  const faqRows: MemoryAIStores['faqRows'] = [];
  const reportRows: AIReport[] = [];
  const bot: BotSettingsRecord = {
    draft: options?.settings ?? DEFAULT_BOT_SETTINGS,
    published: options?.settings ?? null,
    publishedAt: null,
  };
  /** Every conversation of the log, newest first. */
  const summaries = (): AIConversation[] => {
    const byContext = new Map<string, AIConversation>();
    for (const turn of log) {
      const found =
        byContext.get(turn.contextId) ??
        {
          contextId: turn.contextId,
          sub: turn.sub,
          startedAt: turn.at,
          lastAt: turn.at,
          turns: 0,
          routes: 0,
          ratingsUp: 0,
          ratingsDown: 0,
        };
      byContext.set(turn.contextId, found);
      found.turns += 1;
      found.lastAt = turn.at;
      if (turn.kind === 'route') found.routes += 1;
      const rating = ratings.get(`${turn.contextId}#${found.turns}`);
      if (rating === 'up') found.ratingsUp += 1;
      if (rating === 'down') found.ratingsDown += 1;
    }
    return [...byContext.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt));
  };
  const alive = (c: { sub: string | null; seenAt: number }) =>
    c.sub !== null || now().getTime() - c.seenAt <= AI_LIMITS.GUEST_CONTEXT_IDLE_MS;

  return {
    log,
    ratings,
    faqRows,
    reportRows,
    contexts: {
      async open(identity, requested) {
        const found = requested ? contexts.get(requested) : undefined;
        if (requested && found && alive(found)) {
          // adoption: a signed-in caller presenting a guest context takes it over
          if (found.sub === identity.sub || (found.sub === null && identity.sub !== null)) {
            found.sub = identity.sub;
            found.seenAt = now().getTime();
            return requested;
          }
        }
        const id = uuid();
        contexts.set(id, { sub: identity.sub, seenAt: now().getTime(), acted: 0 });
        return id;
      },
      async check(contextId, identity) {
        const found = contexts.get(contextId);
        if (!found || found.sub !== identity.sub || !alive(found)) return false;
        found.seenAt = now().getTime();
        return true;
      },
      async act(contextId) {
        const found = contexts.get(contextId);
        if (found) found.acted = ++acts;
      },
      async continued(sub, opened) {
        if (contexts.get(opened)?.acted) return opened;
        let latest: { id: string; acted: number } | null = null;
        for (const [id, c] of contexts)
          if (c.sub === sub && c.acted > (latest?.acted ?? 0)) latest = { id, acted: c.acted };
        return latest?.id ?? opened;
      },
    },
    turns: {
      async append(turn) {
        log.push(turn);
        const context = contexts.get(turn.contextId);
        if (context && turn.message !== null) context.acted = ++acts;
        return log.filter((t) => t.contextId === turn.contextId).length;
      },
      async recent(contextId, limit) {
        return log
          .filter((t) => t.contextId === contextId)
          .flatMap(({ at, text, capability, message }, i) =>
            message === null
              ? []
              : [{ seq: i + 1, at, text, capability, message, rating: ratings.get(`${contextId}#${i + 1}`) ?? null }]
          )
          .slice(-limit);
      },
      async countRoutes(contextId) {
        return log.filter((t) => t.contextId === contextId && t.kind === 'route').length;
      },
      async rate(contextId, seq, value, owner) {
        const turns = log.filter((t) => t.contextId === contextId);
        if (!Number.isInteger(seq) || seq < 1 || seq > turns.length) return false;
        if (owner !== undefined && turns[seq - 1]?.sub !== owner) return false;
        if (value === null) ratings.delete(`${contextId}#${seq}`);
        else ratings.set(`${contextId}#${seq}`, value);
        return true;
      },
      async history(sub, limit) {
        const owned = summaries().filter((c) => c.sub === sub);
        return owned.slice(0, limit).map(({ contextId, startedAt, lastAt }) => ({
          contextId,
          startedAt,
          lastAt,
          messages: log
            .filter((t) => t.contextId === contextId)
            .map(({ at, text, reply }, i) => ({
              at,
              seq: i + 1,
              text,
              reply,
              rating: ratings.get(`${contextId}#${i + 1}`) ?? null,
            }))
            .filter((m) => m.text !== null || m.reply !== null),
        }));
      },
      async conversations(page, rating) {
        const rows = rating ? summaries().filter((c) => c.ratingsDown > 0) : summaries();
        return pageOf(rows, page, 'lastAt', (c) => [c.lastAt, c.contextId], false);
      },
      async conversation(contextId, page) {
        const turns = log
          .filter((t) => t.contextId === contextId)
          .map((turn, i) => ({ ...turn, seq: i + 1, rating: ratings.get(`${contextId}#${i + 1}`) ?? null }));
        return pageOf(turns, page, 'seq', (t) => [t.seq, String(t.seq)], true);
      },
      async stats(since) {
        const turns = log.filter((t) => t.at >= since);
        const calls = turns.filter((t) => t.kind === 'call');
        const routes = turns.filter((t) => t.kind === 'route');
        const counted = <K extends string>(keys: K[]) =>
          [...new Set(keys)].map((key) => [key, keys.filter((k) => k === key).length] as const);
        const seqs = new Map<string, number>();
        const rated = log.flatMap((t) => {
          const seq = (seqs.get(t.contextId) ?? 0) + 1;
          seqs.set(t.contextId, seq);
          const rating = ratings.get(`${t.contextId}#${seq}`);
          return t.at >= since && rating ? [rating] : [];
        });
        return {
          conversations: new Set(turns.map((t) => t.contextId)).size,
          calls: calls.length,
          routes: routes.length,
          ratingsUp: rated.filter((r) => r === 'up').length,
          ratingsDown: rated.filter((r) => r === 'down').length,
          capabilities: counted(calls.map((t) => t.capability!)).map(([capability, n]) => ({
            capability,
            calls: n,
            errors: calls.filter((t) => t.capability === capability && t.status !== 200).length,
          })),
          outcomes: counted(routes.flatMap((t) => (t.outcome ? [t.outcome] : []))).map(([outcome, count]) => ({
            outcome,
            count,
          })),
        };
      },
    },
    idempotency: memoryIdempotencyKeys({ now }),
    tasks: {
      async create(task) {
        const taskId = uuid();
        tasks.set(taskId, { ...task, taskId, status: 'working' });
        return taskId;
      },
      async get(taskId) {
        return tasks.get(taskId) ?? null;
      },
      async pending(at, page) {
        const working = [...tasks.values()].filter((t) => t.status === 'working' && t.expiresAt > at);
        return pageOf(working, page, 'createdAt', (t) => [t.createdAt, t.taskId], false);
      },
      async transition(taskId, from, to) {
        const found = tasks.get(taskId);
        if (found?.status !== from) return false;
        found.status = to;
        return true;
      },
    },
    faq: {
      async read(language, permissions, key) {
        return faqRows
          .filter(
            (row) =>
              row.language === language &&
              faqReadable(row.permission, permissions) &&
              (key === undefined || row.key === key)
          )
          .slice(0, AI_FAQ.ENTRIES_MAX + 1)
          .map(({ key: k, question, answer, actions }) => ({ key: k, question, answer, actions }));
      },
      async sync(feeder, rows) {
        const id = (r: { language: string; key: string }) => `${r.language}\u0000${r.key}`;
        const incoming = new Map(rows.map((row) => [id(row), row]));
        if (faqRows.some((row) => row.feeder !== feeder && incoming.has(id(row))))
          throw new Error('faq sync: an entry key belongs to another feeder');
        let deleted = 0;
        let written = 0;
        for (let i = faqRows.length - 1; i >= 0; i -= 1)
          if (faqRows[i]!.feeder === feeder && !incoming.has(id(faqRows[i]!))) {
            faqRows.splice(i, 1);
            deleted += 1;
          }
        for (const row of rows) {
          const at = faqRows.findIndex((r) => id(r) === id(row));
          if (at >= 0 && faqRows[at]!.hash === row.hash) continue;
          written += 1;
          if (at >= 0) faqRows[at] = { ...row, feeder };
          else faqRows.push({ ...row, feeder });
        }
        return { written, unchanged: rows.length - written, deleted };
      },
      async list(language, page) {
        const rows = faqRows
          .filter((row) => language === null || row.language === language)
          .map(({ hash: _hash, ...row }) => row);
        return pageOf(rows, page, 'language', (r) => [r.language, r.key], true);
      },
      async save(row) {
        const at = faqRows.findIndex((r) => r.language === row.language && r.key === row.key);
        if (at >= 0 && faqRows[at]!.feeder !== 'editor') return false;
        const stored = { ...row, source: null, hash: '', feeder: 'editor' as const };
        if (at >= 0) faqRows[at] = stored;
        else faqRows.push(stored);
        return true;
      },
      async remove(language, key) {
        const at = faqRows.findIndex((r) => r.language === language && r.key === key && r.feeder === 'editor');
        if (at < 0) return false;
        faqRows.splice(at, 1);
        return true;
      },
    },
    reports: {
      async create(report) {
        const stored: AIReport = {
          ...report,
          reportId: uuid(),
          status: 'open',
          reply: null,
          repliedAt: null,
        };
        reportRows.push(stored);
        return stored;
      },
      async get(reportId) {
        return reportRows.find((r) => r.reportId === reportId) ?? null;
      },
      async reply(reportId, text, at) {
        const found = reportRows.find((r) => r.reportId === reportId);
        if (!found) return false;
        Object.assign(found, { status: 'replied', reply: text, repliedAt: at });
        return true;
      },
      async list(status, page) {
        const rows = reportRows.filter((r) => status === null || r.status === status);
        return pageOf(rows, page, 'createdAt', (r) => [r.createdAt, r.reportId], false);
      },
    },
    settings: {
      async published() {
        return bot.published ?? DEFAULT_BOT_SETTINGS;
      },
      async read() {
        return { ...bot };
      },
      async saveDraft(draft) {
        bot.draft = draft;
      },
      async publish(at) {
        bot.published = bot.draft;
        bot.publishedAt = at;
      },
    },
  };
}
