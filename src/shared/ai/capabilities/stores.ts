// packages/functions/src/shared/ai/capabilities/stores.ts

/**
 * @fileoverview Durable state of the AI capabilities: store interfaces and in-memory stores
 * @description Capability handlers hold no session: every piece of durable state lives behind an
 * explicit handle in these stores. Contexts (the conversation handle `list` issues, checked
 * against the caller on every call; a guest's expires after 30 idle minutes; the one a signed-in
 * caller continues), turns (the log with what the server sent back, its ratings, the owner's past
 * and current conversations), idempotency keys (the framework's, `shared/idempotency`),
 * approval tasks, faq entries (filtered by permission in the store),
 * reports, the bot's settings and their published versions. Each adapter brings its durable stores; the in-memory ones here
 * serve tests and follow the same rules.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import { AI_FAQ, AI_LIMITS, DEFAULT_BOT_SETTINGS, HIDDEN_STATUSES, REMOVED_STATUS } from '@donotdev/core/server';
import type {
  Action,
  AIFaqFeeder,
  BotSettings,
  BotSettingsRead,
  BotVersionRow,
  CallerIdentity,
  CapabilityResult,
  CapabilityUse,
  ChatRating,
  ChatTurn,
  ChatTurnMessage,
  ConversationRow,
  HiddenStatus,
  ReportRow,
  RouterOutcome,
  RouterOutcomeCount,
  StatsCounts,
  TaskStatus,
  UnansweredRow,
} from '@donotdev/core/server';

import { memoryIdempotencyKeys } from '../../idempotency/index.js';
import type { IdempotencyKeys } from '../../idempotency/index.js';
import { sha256Base64Url } from './files.js';
import { pageOf } from './paging.js';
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
  /**
   * An admin's test turn (`AITestMode`): out of the stats, the unanswered texts, the inbox and
   * the account's History, and it never marks the context acted (a test conversation never
   * becomes the tester's own). Absent: a live turn.
   */
  test?: true;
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
  /** Moves the task from `from` to `to`; false when it was not in `from` (or does not exist). */
  transition(taskId: string, from: TaskStatus, to: TaskStatus): Promise<boolean>;
}

/** One conversation as the store summarizes it (`history`): the conversations view's row (`ConversationRow` without its reports count). */
export type AIConversation = Omit<ConversationRow, 'reports'>;

/** The normalized form unanswered texts are grouped by: lower-cased, trimmed, inner spaces collapsed (as `ai_turn_unanswered`). */
export const unansweredKey = (text: string): string => text.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * A typed text the router did not take (`offtopic`), grouped by {@link unansweredKey}
 * and its language: the wire row (`UnansweredRow`, `@donotdev/core`).
 */
export type AIUnanswered = UnansweredRow;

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

/** The turn log of a period, counted (`stats`): the KPI counts, calls per capability, routes per router outcome. */
export interface AIStats extends StatsCounts {
  /** Calls per capability, with those that did not answer 200. */
  capabilities: readonly CapabilityUse[];
  /** Routes per router outcome (a typed text no capability took). */
  outcomes: readonly RouterOutcomeCount[];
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

/** A stored faq entry as the admin function reads it: the row and who wrote it. */
export interface FaqStoredRow extends Omit<FaqRow, 'hash'> {
  feeder: AIFaqFeeder;
}

/**
 * Whether the bot serves a stored faq entry of this CRUD `status`: a live one only, never a draft
 * or a deleted one (`HIDDEN_STATUSES`; `ai_faq_read` and the stores' lists filter alike).
 */
export const faqServed = (status: string): boolean => !(HIDDEN_STATUSES as readonly string[]).includes(status);

/** What one `faqSync` feeder run did. */
export interface FaqSyncResult {
  written: number;
  unchanged: number;
  deleted: number;
}

/**
 * Faq entries. Reads filter on the caller's permissions IN the store (SQL for Postgres): a row the
 * caller may not read never leaves the database. Reads serve live rows only ({@link faqServed}):
 * the admin's CRUD may leave a draft or delete an entry. The admin writes entries through the
 * `ai_faq_entries` CRUD; the store writes the crawl's.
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
   * identity (language, key) belongs to another feeder's entry not deleted.
   */
  sync(feeder: 'crawl', rows: readonly FaqRow[]): Promise<FaqSyncResult>;
  /**
   * Every live entry, by language then key, one page; `language` / `key` (non-null) narrow to
   * that language / that key exactly.
   */
  list(
    filter: { language: string | null; key: string | null },
    page: PageRequest
  ): Promise<readonly FaqStoredRow[]>;
}

/** A report (contact form, problem, bug) as stored, who sent it, about what, and the reply: the wire row (`ReportRow`, `@donotdev/core`). */
export type AIReport = ReportRow;

/** What a built-in gives to store a new report. */
export type AIReportInput = Omit<AIReport, 'reportId' | 'status' | 'reply' | 'repliedAt'>;

/** Reports of the bot (written by the built-ins, replied through `reportReply`). */
export interface ReportStore {
  create(report: AIReportInput): Promise<AIReport>;
  get(reportId: string): Promise<AIReport | null>;
  /** Records a reply; false when the report does not exist. */
  reply(reportId: string, text: string, at: string): Promise<boolean>;
  /** How many reports wait for a reply (`open`). */
  openCount(): Promise<number>;
}

/**
 * The files a call uploads (`upload_required`, `files.ts`), in the app's private bucket: the
 * server names each path, signs its upload, then checks what arrived before the handler runs.
 */
export interface FileStore {
  /** A URL a `PUT` of the bytes of `path` goes to: this path only, valid `AI_LIMITS.UPLOAD_TTL_MS`. */
  signUpload(path: string): Promise<string>;
  /** The stored file's size and type; null when nothing is stored at `path`. */
  stat(path: string): Promise<{ size: number; mimeType: string } | null>;
  /** The SHA-256 of its bytes, base64url without padding; null when nothing is stored at `path`. */
  sha256(path: string): Promise<string | null>;
  /** Removes stored files (one that did not arrive as declared); a missing path is no error. */
  remove(paths: readonly string[]): Promise<void>;
}

// A bot's settings, the draft edits and the approval vocabulary are the admin wire types
// (`@donotdev/core`, `types/src/ai/admin.ts`), re-exported for the package's public API.
export type { ApprovalMode, ApprovalSource, BotDraftEdits, BotSettings } from '@donotdev/core/server';

/** A bot's settings as the editor sees them, the draft it edits and the published ones: `botSettings`' output (`BotSettingsRead`, `@donotdev/core`). */
export type BotSettingsRecord = BotSettingsRead;

/** One publish of the bot's settings as stored: the history row (`BotVersionRow`, `@donotdev/core`). */
export type AIBotVersion = BotVersionRow;

/** One publish with the settings it published. */
export interface AIBotVersionRecord extends AIBotVersion {
  settings: BotSettings;
}

/** What a publish records: the checked settings, the note, the author and the time. */
export interface BotRelease {
  settings: BotSettings;
  note: string;
  author: string | null;
  at: string;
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
     * Logs a turn; returns its `seq`, the context's next number (1, 2, 3…). A live turn with a
     * `message` marks the context acted (a test turn never does).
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
    /** The account's conversations with their exchanges (live turns), newest first, at most `limit`. */
    history(sub: string, limit: number): Promise<readonly AIPastConversation[]>;
    /** The live turns of [`since`, `until`), counted (test turns left out). */
    stats(since: string, until: string): Promise<AIStats>;
    /**
     * The typed texts the router answered `offtopic` in [`since`, `until`) (live
     * turns not flagged handled), grouped by {@link unansweredKey} and language: most frequent
     * first (then latest, then key), at most `limit`.
     */
    unanswered(since: string, until: string, limit: number): Promise<readonly AIUnanswered[]>;
    /**
     * Flags handled every live turn `unanswered` would group under `text` (its
     * {@link unansweredKey}) and `language`, not flagged yet (Postgres: one
     * `ai_turn_unanswered_handled` call); returns how many. They leave the list; a later ask is
     * a new turn, so the question comes back, counted from there.
     */
    markHandled(text: string, language: string): Promise<number>;
  };
  /** The framework's idempotency keys (`shared/idempotency`), the same store CRUD writes use. */
  idempotency: IdempotencyKeys;
  tasks: TaskStore;
  faq: FaqStore;
  reports: ReportStore;
  files: FileStore;
  /** This bot's settings (`published` names the bot; the others are the store's own bot). */
  settings: {
    published(bot: string): Promise<BotSettings>;
    /** The draft and the published settings (a bot never edited: the defaults as draft). */
    read(): Promise<BotSettingsRecord>;
    /** Replaces the draft (`botSettingsRestore`). */
    saveDraft(draft: BotSettings): Promise<void>;
    /**
     * Publishes `release.settings` (the draft the caller checked) and records the version, in
     * one transaction; keeps the last `AI_LIMITS.BOT_VERSIONS_KEPT` versions. Returns the
     * version's id.
     */
    publish(release: BotRelease): Promise<string>;
    /** One published version with its settings; null when the bot has none of that id. */
    version(versionId: string): Promise<AIBotVersionRecord | null>;
  };
}

/**
 * The settings a request of the bot's endpoints is served with: the published ones, or the
 * editor's draft in the admin's test mode (`AITestMode.draft`). The one read of the served
 * settings (`list`, `route`, `runCapability`, MCP `tools/list`, `describe`).
 *
 * @param stores - The AI stores
 * @param bot - The bot (`AIDefinition.bot`)
 * @param draft - The draft (test mode only), else the published settings
 * @returns The settings
 */
export async function settingsFor(stores: AIStores, bot: string, draft: boolean): Promise<BotSettings> {
  return draft ? (await stores.settings.read()).draft : stores.settings.published(bot);
}

/** In-memory stores plus what tests inspect. */
export interface MemoryAIStores extends AIStores {
  /** Every appended turn, in order. */
  readonly log: AITurn[];
  /** Ratings by `<contextId>#<seq>`. */
  readonly ratings: Map<string, ChatRating>;
  /** The turns flagged handled (`turns.markHandled`). */
  readonly handled: Set<AITurn>;
  /** Every stored faq row, with its feeder and CRUD status (a test sets `draft` / `deleted` as the CRUD would). */
  readonly faqRows: (FaqRow & { feeder: 'editor' | 'crawl'; status: 'available' | HiddenStatus })[];
  /** Every task by id (the rows the admin's CRUD reads). */
  readonly taskRows: ReadonlyMap<string, AITask>;
  /** Every stored report. */
  readonly reportRows: AIReport[];
  /**
   * The files stored by path (a test puts what the caller uploaded; `signUpload` gives
   * `memory://upload/<path>`).
   */
  readonly fileRows: Map<string, { mimeType: string; bytes: Uint8Array<ArrayBuffer> }>;
  /** Every kept version, oldest first. */
  readonly versionRows: AIBotVersionRecord[];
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
  const REMOVED: HiddenStatus = REMOVED_STATUS;
  /** `acted`: the order of the visitor's last act in it (0: only opened). */
  const contexts = new Map<string, { sub: string | null; seenAt: number; acted: number }>();
  let acts = 0;
  const tasks = new Map<string, AITask>();
  const log: AITurn[] = [];
  const ratings = new Map<string, ChatRating>();
  const handled = new Set<AITurn>();
  const faqRows: MemoryAIStores['faqRows'] = [];
  const reportRows: AIReport[] = [];
  const fileRows: MemoryAIStores['fileRows'] = new Map();
  const versionRows: AIBotVersionRecord[] = [];
  const bot: BotSettingsRecord = {
    draft: options?.settings ?? DEFAULT_BOT_SETTINGS,
    published: options?.settings ?? null,
    publishedAt: null,
  };
  /** A turn's rating, by its context and number. */
  const ratingOf = (contextId: string, seq: number) => ratings.get(`${contextId}#${seq}`) ?? null;
  /** Every conversation of the log (live turns), newest first. */
  const summaries = (): AIConversation[] => {
    const byContext = new Map<string, AIConversation>();
    const seqs = new Map<string, number>();
    for (const turn of log) {
      const seq = (seqs.get(turn.contextId) ?? 0) + 1;
      seqs.set(turn.contextId, seq);
      if (turn.test) continue;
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
      const rating = ratingOf(turn.contextId, seq);
      if (rating === 'up') found.ratingsUp += 1;
      if (rating === 'down') found.ratingsDown += 1;
    }
    return [...byContext.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt));
  };
  /** A live turn the router answered `offtopic`, not flagged handled. */
  const unansweredTurn = (t: AITurn) =>
    !t.test && t.kind === 'route' && t.outcome === 'offtopic' && !handled.has(t);
  const alive = (c: { sub: string | null; seenAt: number }) =>
    c.sub !== null || now().getTime() - c.seenAt <= AI_LIMITS.GUEST_CONTEXT_IDLE_MS;

  return {
    log,
    ratings,
    handled,
    faqRows,
    taskRows: tasks,
    reportRows,
    fileRows,
    versionRows,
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
        if (context && turn.message !== null && !turn.test) context.acted = ++acts;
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
            // a test turn is never History; seq counts every turn of the context
            .flatMap(({ at, text, reply, test }, i) =>
              test || (text === null && reply === null)
                ? []
                : [{ at, seq: i + 1, text, reply, rating: ratings.get(`${contextId}#${i + 1}`) ?? null }]
            ),
        }));
      },
      async stats(since, until) {
        const within = (t: AITurn) => !t.test && t.at >= since && t.at < until;
        const turns = log.filter(within);
        const calls = turns.filter((t) => t.kind === 'call');
        const routes = turns.filter((t) => t.kind === 'route');
        const counted = <K extends string>(keys: K[]) =>
          [...new Set(keys)].map((key) => [key, keys.filter((k) => k === key).length] as const);
        const seqs = new Map<string, number>();
        const rated = log.flatMap((t) => {
          const seq = (seqs.get(t.contextId) ?? 0) + 1;
          seqs.set(t.contextId, seq);
          const rating = ratingOf(t.contextId, seq);
          return within(t) && rating ? [rating] : [];
        });
        return {
          conversations: new Set(turns.map((t) => t.contextId)).size,
          calls: calls.length,
          routes: routes.length,
          errors: calls.filter((t) => t.status !== 200).length,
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
      async unanswered(since, until, limit) {
        const groups = new Map<string, AIUnanswered>();
        for (const t of log) {
          if (!unansweredTurn(t) || t.at < since || t.at >= until || t.text === null || t.text.trim() === '') continue;
          const key = `${unansweredKey(t.text)}\u0000${t.language}`;
          const found = groups.get(key);
          const latest = { text: t.text, lastAt: t.at, contextId: t.contextId, language: t.language };
          if (!found) groups.set(key, { ...latest, count: 1 });
          else {
            found.count += 1;
            if (t.at >= found.lastAt) Object.assign(found, latest);
          }
        }
        return [...groups.entries()]
          .sort(
            ([ka, a], [kb, b]) =>
              b.count - a.count || b.lastAt.localeCompare(a.lastAt) || (ka < kb ? -1 : ka > kb ? 1 : 0)
          )
          .slice(0, limit)
          .map(([, group]) => group);
      },
      async markHandled(text, language) {
        const key = unansweredKey(text);
        const marked = log.filter(
          (t) => unansweredTurn(t) && t.language === language && t.text !== null && unansweredKey(t.text) === key
        );
        for (const t of marked) handled.add(t);
        return marked.length;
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
              faqServed(row.status) &&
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
        // a deleted entry is gone (the partial unique index): its key is free
        const kept = (row: (typeof faqRows)[number]) => row.status !== REMOVED;
        if (faqRows.some((row) => kept(row) && row.feeder !== feeder && incoming.has(id(row))))
          throw new Error('faq sync: an entry key belongs to another feeder');
        let deleted = 0;
        let written = 0;
        for (let i = faqRows.length - 1; i >= 0; i -= 1)
          if (faqRows[i]!.feeder === feeder && !incoming.has(id(faqRows[i]!))) {
            faqRows.splice(i, 1);
            deleted += 1;
          }
        for (const row of rows) {
          const at = faqRows.findIndex((r) => kept(r) && id(r) === id(row));
          if (at >= 0 && faqRows[at]!.hash === row.hash) continue;
          written += 1;
          if (at >= 0) faqRows[at] = { ...faqRows[at]!, ...row, feeder };
          else faqRows.push({ ...row, feeder, status: 'available' });
        }
        return { written, unchanged: rows.length - written, deleted };
      },
      async list({ language, key }, page) {
        const rows = faqRows
          .filter(
            (row) =>
              faqServed(row.status) &&
              (language === null || row.language === language) &&
              (key === null || row.key === key)
          )
          .map(({ hash: _hash, status: _status, ...row }) => row);
        return pageOf(rows, page, 'language', (r) => [r.language, r.key], true);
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
      async openCount() {
        return reportRows.filter((r) => r.status === 'open').length;
      },
    },
    files: {
      async signUpload(path) {
        return `memory://upload/${path}`;
      },
      async stat(path) {
        const file = fileRows.get(path);
        return file ? { size: file.bytes.byteLength, mimeType: file.mimeType } : null;
      },
      async sha256(path) {
        const file = fileRows.get(path);
        return file ? sha256Base64Url(file.bytes) : null;
      },
      async remove(paths) {
        for (const path of paths) fileRows.delete(path);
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
      async publish({ settings, note, author, at }) {
        // one step, as `ai_bot_publish`: the checked settings, the version, the cap
        bot.published = settings;
        bot.publishedAt = at;
        const versionId = uuid();
        versionRows.push({ versionId, note, author, publishedAt: at, settings });
        const kept = new Set(
          pageOf(
            versionRows,
            { limit: AI_LIMITS.BOT_VERSIONS_KEPT, after: null },
            'publishedAt',
            (r) => [r.publishedAt, r.versionId],
            false
          ).map((r) => r.versionId)
        );
        for (let i = versionRows.length - 1; i >= 0; i -= 1)
          if (!kept.has(versionRows[i]!.versionId)) versionRows.splice(i, 1);
        return versionId;
      },
      async version(versionId) {
        return versionRows.find((r) => r.versionId === versionId) ?? null;
      },
    },
  };
}
