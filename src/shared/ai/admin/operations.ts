/**
 * @fileoverview The operations of the admin function: the bot's management that is not a plain row edit
 * @description The bot console manages the bot's capabilities (public-facing labels, buttons,
 * options) and reviews its use. It reads and edits the `ai_*` rows through their generated CRUD
 * (`@donotdev/ai/entities`: the bot's settings, faq entries, reports, versions, turns, tasks, the
 * conversations view). What is not a plain row edit, or reads what lives in the app's server
 * code, is an operation of the admin function (`AI_ADMIN_FUNCTION`, one path each), never a
 * capability: the capabilities are the public API, what the bot and agents expose to end users
 * with their rights. The adapter checks each operation's `task` (`AI_TENANT_ACCESS`, on the
 * server) and runs it through `runAIAdmin` (`./run.ts`).
 * - `botSettingsPublish`: the draft becomes the settings the server applies, with a version, in
 *   one store step (`ai_bot_publish`), after its checks (`publishIssues`);
 * - `botSettingsRestore`: a version into the draft, never published;
 * - `approve` / `refuse`: settle a held operation (a manual-approval task); a person only (D14);
 * - `reportReply`: mails a reply to a report's author and records it;
 * - `unansweredHandled`: flags an unanswered question handled;
 * - `faqSync`: the site's FAQ crawl into the bot's crawled faq entries, when the app gives its
 *   sitemap;
 * - `stats`: the overview (KPIs against the previous period, unanswered questions);
 * - `botCapabilities`: every capability with its modes and use (an entity verb: one row per
 *   table, `"<verb>.<table>"`), the personas, whether the
 *   caller may test the bot (`canTest`) and which optional operations the app configured
 *   (`canReply`, `canSyncFaq`);
 * - `botTexts`: every text key, its default (the framework's and the app's code) and overrides;
 * - `botTextsSave`, `botTextsPublish`: the wording alone, for who may not change the rest of the
 *   settings (a tenant's admin): the draft's texts edited, then published over the published settings;
 * - `botScript`: the personas, welcome variants, scope and faq entries as a tree, with its checks.
 * An agent (a call carrying `act`) can never lower an approval: publish and restore refuse it any
 * change that turns a capability's effective mode (`approvalOf`) from manual to automatic. Each
 * input and output schema has the shape of its wire type in `@donotdev/core`
 * (`types/src/ai/admin.ts`), checked at compile time at the end of this file.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import {
  AI_APPROVAL_MODES,
  AI_APPROVAL_SOURCES,
  AI_CAPABILITY_ORIGINS,
  AI_ENTITY_VERBS,
  AI_STARTS,
  AI_BROKEN_TARGETS,
  AI_ENTRY_FEEDERS,
  AI_LIMITS,
  AI_ROUTER_OUTCOMES,
  AI_SETTINGS_LAYERS,
  AI_TASK_STATUSES,
  applyTextEdits,
  DEFAULT_BOT_SETTINGS,
  FAQ_CAPABILITY,
  withDraftTexts,
} from '@donotdev/core/server';
import type {
  Action,
  AIAdminOperationName,
  AIBotTask,
  ApprovalDecisionInput,
  ApprovalSettled,
  BotCapabilitiesInput,
  BotCapabilitiesPage,
  BotScript,
  BotSettings,
  BotSettingsPublishInput,
  BotSettingsRestoreInput,
  BotStats,
  BotTextsInput,
  BotTextsPage,
  BotTextsSaveInput,
  BrokenTarget,
  CapabilityResult,
  CardAction,
  PublishResult,
  FaqSynced,
  ReportReplied,
  ReportReplyInput,
  RestoreResult,
  SavedResult,
  StatsInput,
  UnansweredHandledInput,
  UnansweredHandledResult,
  When,
} from '@donotdev/core/server';

import { logger } from '../../logger.js';
import { fieldError, IsoDateTime } from '../builtins/common.js';
import type { Expect, SameShape } from '../builtins/common.js';
import { crawlFaq, toRows } from '../builtins/faqSync.js';
import { escapeHtml, ReportTextSchema, resolveAddresses } from '../builtins/reportReply.js';
import type { ReportMail } from '../builtins/reportReply.js';
import { byAgent } from '../capabilities/caller.js';
import { capabilityUnits } from '../capabilities/define.js';
import type { AIAdminContext, AIPersona, CapabilityUnit } from '../capabilities/define.js';
import { capabilityCard } from '../capabilities/list.js';
import { PageInputFields, PageOutputFields, pageOf, readPage } from '../capabilities/paging.js';
import { approvalOf, textsFor } from '../capabilities/run.js';
import { settingsFor } from '../capabilities/stores.js';
import { scriptOf } from '../capabilities/script.js';
import { readTask } from '../capabilities/tasks.js';
import { textKeyBase } from '../capabilities/translate.js';
import type { Texts } from '../capabilities/translate.js';
import { describeWhen, whenFacts, whenSettledFor } from '../capabilities/when.js';
import { buttonTargets, entryOf, own, textDefaults } from './bot.js';
import type { ScriptEntry } from './bot.js';
import { Count, Language, Name, PersonaLabelSchema, Uuid, UuidInput } from './schemas.js';


/** Input schemas are flat Valibot objects, like a capability's. */
type AdminInputSchema =
  | v.ObjectSchema<v.ObjectEntries, undefined>
  | v.StrictObjectSchema<v.ObjectEntries, undefined>;

/**
 * One operation of the admin function: its input and output schemas (the output checked on every
 * answer: a mismatch is a bug, 500), whether it writes (an idempotency key is then required) and
 * whether only a person may run it.
 */
export interface AIAdminOperation<P> {
  readonly name: AIAdminOperationName;
  readonly inputSchema: AdminInputSchema;
  readonly outputSchema: v.GenericSchema;
  /** A write: an `Idempotency-Key` is required, a repeat replays the first answer. */
  readonly write: boolean;
  /** Only a person runs it: refused to an agent (`byAgent`), before it runs. */
  readonly personOnly: boolean;
  /** What it does to the bot: who runs it on a tenant's bot (`AI_TENANT_ACCESS`), checked by the adapter first. */
  readonly task: AIBotTask;
  /** Runs the validated input for the caller. */
  readonly run: (input: unknown, ctx: AIAdminContext<P>) => Promise<CapabilityResult>;
}

/** What {@link defineAdminOperation} takes: the operation with its input typed by its schema. */
interface AdminOperationDefinition<I extends AdminInputSchema, O extends v.GenericSchema, P> {
  name: AIAdminOperationName;
  inputSchema: I;
  outputSchema: O;
  write: boolean;
  personOnly?: true;
  task: AIBotTask;
  run: (input: v.InferOutput<I>, ctx: AIAdminContext<P>) => Promise<CapabilityResult<v.InferOutput<O>>>;
}

function defineAdminOperation<I extends AdminInputSchema, O extends v.GenericSchema, P>(
  def: AdminOperationDefinition<I, O, P>
): AIAdminOperation<P> {
  return {
    name: def.name,
    inputSchema: def.inputSchema,
    outputSchema: def.outputSchema,
    write: def.write,
    personOnly: def.personOnly === true,
    task: def.task,
    // why: runAIAdmin parses the input with def.inputSchema before any run, so it is InferOutput<I>
    run: (input, ctx) => def.run(input as v.InferOutput<I>, ctx),
  };
}


/** The note of a publish ("what changed?"), trimmed, required. */
const Note = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(AI_LIMITS.VERSION_NOTE_MAX));

/** Every gated unit of the app: its capabilities, an entity verb once per table (`capabilityUnits`). */
function unitsOf<P>(ctx: Pick<AIAdminContext<P>, 'ai'>): CapabilityUnit<P>[] {
  return ctx.ai.capabilities.flatMap((cap) => capabilityUnits(cap));
}

/**
 * The refusal of a settings change an agent makes (`act`) that lowers an approval: one issue per
 * capability whose effective mode (`approvalOf`) is manual under `from` and automatic under `to`.
 * Null for a person, or when nothing is lowered: only a person trusts an action.
 */
function agentLowersApproval<P>(
  ctx: AIAdminContext<P>,
  from: BotSettings,
  to: BotSettings
): CapabilityResult<never> | null {
  if (!byAgent(ctx.channel, ctx.caller)) return null;
  const issues = unitsOf(ctx)
    .filter((unit) => approvalOf(unit, from).mode === 'manual' && approvalOf(unit, to).mode === 'auto')
    .map((unit) => ({
      path: `approval.${unit.name}`,
      message: ctx.t('capability.botSettingsSave.agentApproval', { name: unit.name }),
    }));
  return issues.length > 0 ? { resultType: 'complete', isError: true, issues } : null;
}

/** Why a button leads nowhere, in the editor's words. */
function brokenMessage<P>(ctx: AIAdminContext<P>, action: Action, broken: BrokenTarget): string {
  if (broken === 'capability')
    return ctx.t('capability.botSettingsPublish.unknownCapability', { name: action.name });
  if (broken === 'button') return ctx.t('capability.botSettingsPublish.notButton', { name: action.name });
  const entry = entryOf(action);
  return entry === null
    ? ctx.t('capability.botSettingsPublish.noEntry')
    : ctx.t('capability.botSettingsPublish.unknownEntry', { entry });
}

/**
 * What refuses a draft's publish (see `botSettingsPublish`): one issue per unknown text key,
 * manual approval without `approval`, unknown welcome variant and
 * broken button, its path in the draft.
 */
async function publishIssues<P>(
  ctx: AIAdminContext<P>,
  draft: BotSettings
): Promise<{ path: string; message: string }[]> {
  const issues: { path: string; message: string }[] = [];
  const { bases } = textDefaults(ctx, [draft]);
  for (const [language, texts] of Object.entries(draft.texts))
    for (const key of Object.keys(texts)) {
      const path = `texts.${language}.${key}`;
      if (!bases.has(textKeyBase(key)))
        issues.push({
          path,
          message: ctx.t('capability.botSettingsPublish.unknownText', { key, language }),
        });
    }
  const units = new Map(unitsOf(ctx).map((unit) => [unit.name, unit]));
  for (const [name, mode] of Object.entries(draft.approval))
    if (mode === 'manual' && units.get(name)?.approval === undefined)
      issues.push({
        path: `approval.${name}`,
        message: ctx.t('capability.botSettingsPublish.noApproval', { name }),
      });
  const variants = new Set(ctx.ai.definition.welcome.map((variant) => variant.id));
  const buttons: [string, Action][] = [];
  for (const [id, actions] of Object.entries(draft.welcome ?? {})) {
    if (!variants.has(id))
      issues.push({
        path: `welcome.${id}`,
        message: ctx.t('capability.botSettingsPublish.unknownWelcome', { id }),
      });
    actions.forEach((action, i) => buttons.push([`welcome.${id}.${i}`, action]));
  }
  (draft.scope ?? []).forEach((action, i) => buttons.push([`scope.${i}`, action]));
  if (buttons.length === 0) return issues;
  const targets = await buttonTargets(ctx);
  for (const [path, action] of buttons) {
    const broken = targets.broken(action);
    if (broken) issues.push({ path, message: brokenMessage(ctx, action, broken) });
  }
  return issues;
}

const BotSettingsPublishInputSchema = v.object({ note: Note });

const PublishOutputSchema = v.object({ publishedAt: IsoDateTime, versionId: Uuid });

/** Publishes checked settings as a new version, or answers why they cannot be ({@link publishIssues}). */
async function publishSettings<P>(
  ctx: AIAdminContext<P>,
  settings: BotSettings,
  note: string
): Promise<CapabilityResult<PublishResult>> {
  const issues = await publishIssues(ctx, settings);
  if (issues.length > 0) return { resultType: 'complete', isError: true, issues };
  const publishedAt = ctx.now().toISOString();
  const versionId = await ctx.stores.settings.publish({
    settings,
    note,
    author: ctx.caller.sub,
    at: publishedAt,
  });
  return { resultType: 'complete', structuredContent: { publishedAt, versionId } };
}

/**
 * `botSettingsPublish`: the draft becomes the settings the server applies, recorded as a version
 * with the editor's `note` ("what changed?", required) and the caller's account as author: one
 * store step (`ai_bot_publish`, one transaction), which keeps the last
 * `AI_LIMITS.BOT_VERSIONS_KEPT` versions. What is published is the draft checked here, even when
 * the draft changes meanwhile. Refused (an issue per problem, nothing published) while the draft
 * overrides a text key no layer defines (framework, app, a capability's code description; a
 * plural form of a known key is known), asks manual approval
 * of a capability that defines no `approval` (its run would throw), names a welcome variant the
 * code does not have, or holds a button whose target does not exist (a capability the app lacks,
 * a faq entry neither live nor stored) or that `button` does not start (`startedBy`).
 * Checked here, once, for every adapter. Refused to an agent when the draft lowers an approval of
 * the published settings.
 */
function botSettingsPublish<P>(): AIAdminOperation<P> {
  return defineAdminOperation({
    name: 'botSettingsPublish',
    inputSchema: BotSettingsPublishInputSchema,
    outputSchema: PublishOutputSchema,
    write: true,
    task: 'setup',
    run: async (input, ctx) => {
      const { draft, published } = await ctx.stores.settings.read();
      const lowered = agentLowersApproval(ctx, published ?? DEFAULT_BOT_SETTINGS, draft);
      if (lowered) return lowered;
      return publishSettings(ctx, draft, input.note);
    },
  });
}

/**
 * `botTextsPublish`: the draft's texts go live, with their version and note; everything else stays
 * as published (never published: the code's). What the draft holds besides its texts stays a
 * draft. Checked and recorded as {@link botSettingsPublish} does.
 */
function botTextsPublish<P>(): AIAdminOperation<P> {
  return defineAdminOperation({
    name: 'botTextsPublish',
    inputSchema: BotSettingsPublishInputSchema,
    outputSchema: PublishOutputSchema,
    write: true,
    task: 'words',
    run: async (input, ctx) => {
      const { draft, published } = await ctx.stores.settings.read();
      return publishSettings(ctx, withDraftTexts(published ?? DEFAULT_BOT_SETTINGS, draft), input.note);
    },
  });
}

/** Whether two settings give every unit of the app the same effective approval mode (`approvalOf`). */
function sameApproval<P>(ctx: AIAdminContext<P>, a: BotSettings, b: BotSettings): boolean {
  return unitsOf(ctx).every((unit) => approvalOf(unit, a).mode === approvalOf(unit, b).mode);
}

const BotSettingsRestoreInputSchema = v.object({
  versionId: UuidInput,
  approval: v.optional(v.boolean(), false),
});

const RestoreOutputSchema = v.object({ restored: v.literal(true), approvalDiffers: v.boolean() });

/**
 * `botSettingsRestore`: copies a published version's settings into the DRAFT (never publishes:
 * `botSettingsPublish` does, with its checks). The draft's approval modes are kept unless
 * `approval` is true: a restore never silently turns a manual approval back to automatic.
 * `approvalDiffers`: the draft's approval modes now differ from the version's (kept ones), for
 * the screen to offer restoring them too. An unknown id is refused on `versionId`. Refused to an
 * agent when the restored approval modes lower one of the draft's.
 */
function botSettingsRestore<P>(): AIAdminOperation<P> {
  return defineAdminOperation({
    name: 'botSettingsRestore',
    inputSchema: BotSettingsRestoreInputSchema,
    outputSchema: RestoreOutputSchema,
    write: true,
    task: 'setup',
    run: async (input, ctx) => {
      const [found, { draft }] = await Promise.all([
        ctx.stores.settings.version(input.versionId),
        ctx.stores.settings.read(),
      ]);
      if (!found) return fieldError('versionId', ctx.t('capability.botSettingsRestore.unknown'));
      const approval = input.approval ? found.settings.approval : draft.approval;
      const next = { ...found.settings, approval };
      const lowered = agentLowersApproval(ctx, draft, next);
      if (lowered) return lowered;
      await ctx.stores.settings.saveDraft(next);
      return {
        resultType: 'complete',
        structuredContent: {
          restored: true as const,
          approvalDiffers: !sameApproval(ctx, next, found.settings),
        },
      };
    },
  });
}


const TaskInputSchema = v.object({ taskId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)) });

const SettledSchema = v.object({ taskId: v.string(), status: v.picklist(AI_TASK_STATUSES) });

/** Reads a task still waiting for a decision, or null. */
async function waiting<P>(ctx: AIAdminContext<P>, taskId: string) {
  const task = await readTask(ctx.stores, taskId, ctx.now);
  return task?.status === 'working' ? task : null;
}

function settled<P>(ctx: AIAdminContext<P>): CapabilityResult<never> {
  return fieldError('taskId', ctx.t('capability.approve.settled'));
}

/**
 * `approve`: `{ taskId }` → the task settled `completed` (its input ran) or `failed`. A person
 * only (D14): refused to an agent (`act`), whose task stays waiting. Every status change is the
 * store's compare-and-set `transition`: two approvers, or an approval racing the expiry, settle a
 * task once; the loser is told it is settled. It claims the task (`working` → `completed`), then
 * runs its stored input as the requester (`ctx.runTask`: their `when` checked again); a run that
 * does not complete moves it to `failed`. A person may settle their own request.
 */
function approve<P>(): AIAdminOperation<P> {
  return defineAdminOperation({
    name: 'approve',
    inputSchema: TaskInputSchema,
    outputSchema: SettledSchema,
    write: true,
    task: 'review',
    personOnly: true,
    run: async (input, ctx) => {
      const task = await waiting(ctx, input.taskId);
      if (!task || !(await ctx.stores.tasks.transition(task.taskId, 'working', 'completed')))
        return settled(ctx);
      let ran = false;
      try {
        const result = await ctx.runTask(task);
        ran = result.resultType === 'complete' && !('isError' in result);
      } catch (error) {
        await logger.error('[ai] approve: the approved task failed to run', { taskId: task.taskId, error });
      }
      if (!ran) await ctx.stores.tasks.transition(task.taskId, 'completed', 'failed');
      return {
        resultType: 'complete',
        structuredContent: { taskId: task.taskId, status: ran ? ('completed' as const) : ('failed' as const) },
      };
    },
  });
}

/** `refuse`: `{ taskId }` → the task settled `failed`; its input never runs. A person only, like `approve`. */
function refuse<P>(): AIAdminOperation<P> {
  return defineAdminOperation({
    name: 'refuse',
    inputSchema: TaskInputSchema,
    outputSchema: SettledSchema,
    write: true,
    task: 'review',
    personOnly: true,
    run: async (input, ctx) => {
      const task = await waiting(ctx, input.taskId);
      if (!task || !(await ctx.stores.tasks.transition(task.taskId, 'working', 'failed')))
        return settled(ctx);
      return { resultType: 'complete', structuredContent: { taskId: task.taskId, status: 'failed' as const } };
    },
  });
}


/** What `reportReply` needs from the app: how replies are mailed, and its accounts' addresses. */
export interface AIReportReplyOptions<P> {
  /**
   * The e-mail provider and the sender of replies (`addresses.from`, resolved at send time; the
   * recipient is the report's author, `addresses.to` is not used). A failed send fails the call,
   * nothing recorded.
   */
  mail: ReportMail<P>;
  /**
   * The address of a signed-in author whose report carries none (the app's accounts): a report
   * of a guest carries the address they typed.
   */
  address?: (sub: string, platform: P) => Promise<string | null>;
}

const ReportReplyInputSchema = v.object({
  reportId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  text: ReportTextSchema,
});

const ReportRepliedSchema = v.object({ replied: v.literal(true) });

/**
 * `reportReply`: `{ reportId, text }` → the reply mailed to the author (subject
 * `capability.reportReply.subject` in the report's language, the text escaped) and recorded on the report. An unknown
 * report: `capability.reportReply.unknown`; an author with no address:
 * `capability.reportReply.noAddress`; nothing sent.
 */
function reportReply<P>(o: AIReportReplyOptions<P>): AIAdminOperation<P> {
  return defineAdminOperation({
    name: 'reportReply',
    inputSchema: ReportReplyInputSchema,
    outputSchema: ReportRepliedSchema,
    write: true,
    task: 'review',
    run: async (input, ctx) => {
      const report = await ctx.stores.reports.get(input.reportId);
      if (!report) return fieldError('reportId', ctx.t('capability.reportReply.unknown'));
      const to =
        report.email ??
        (report.sub !== null && o.address ? await o.address(report.sub, ctx.platform) : null);
      if (!to) return fieldError('reportId', ctx.t('capability.reportReply.noAddress'));
      const settings = await settingsFor(ctx.stores, ctx.ai.definition.bot, false);
      const texts = await textsFor(ctx.ai, report.language, settings, ctx.frameworkTexts);
      const addresses = await resolveAddresses(o.mail, ctx.platform);
      await o.mail.email.send({
        from: addresses.from,
        to,
        subject: texts.t('capability.reportReply.subject'),
        html: `<p>${escapeHtml(input.text).replace(/\n/g, '<br>')}</p>`,
      });
      if (!(await ctx.stores.reports.reply(report.reportId, input.text, ctx.now().toISOString())))
        throw new Error(`reportReply: report ${report.reportId} vanished while replying`);
      return { resultType: 'complete', structuredContent: { replied: true as const } };
    },
  });
}


/** What `faqSync` needs from the app: its site's sitemap. */
export interface AIFaqSyncOptions {
  /** The site's sitemap (or sitemap index); only pages of its origin are read. */
  sitemap: string;
  /** The HTTP client, injectable for tests. Default `fetch`. */
  fetch?: typeof fetch;
}

const FaqSyncInputSchema = v.object({});

const FaqSyncedSchema = v.object({
  crawl: v.object({ written: Count, unchanged: Count, deleted: Count }),
});

/**
 * `faqSync`: the site's FAQ crawl (`crawlFaq`) written into the bot's crawled faq entries, the
 * crawl's whole set at once (new inserted, changed updated, vanished deleted; the editor's entries
 * never touched). Replaces a whole set (destructive); the same run twice changes nothing more.
 * A failed page or an entry out of bounds fails the run: nothing written.
 *
 * @throws {Error} A `sitemap` that is not a URL
 */
function faqSync<P>(o: AIFaqSyncOptions): AIAdminOperation<P> {
  new URL(o.sitemap);
  const get = o.fetch ?? fetch;
  return defineAdminOperation({
    name: 'faqSync',
    inputSchema: FaqSyncInputSchema,
    outputSchema: FaqSyncedSchema,
    write: true,
    task: 'words',
    run: async (_input, ctx) => {
      const crawl = await ctx.stores.faq.sync('crawl', await toRows(await crawlFaq(get, o.sitemap)));
      return { resultType: 'complete', structuredContent: { crawl } };
    },
  });
}


/** Longest stats period, in days. */
const STATS_DAYS_MAX = 366;
/** A stats period, in days. */
const Days = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(STATS_DAYS_MAX));
/** Most unanswered questions `stats` returns. */
const UNANSWERED_MAX = 50;

/** The start of a period of `days` days ending now, on the run's clock. */
function sinceDays<P>(ctx: AIAdminContext<P>, days: number): string {
  return new Date(ctx.now().getTime() - days * 86_400_000).toISOString();
}

/** What `unansweredHandled` takes: an unanswered question as `stats` lists it. */
const UnansweredHandledInputSchema = v.object({
  text: v.pipe(v.string(), v.trim(), v.minLength(1)),
  language: Language,
});

const UnansweredHandledOutputSchema = v.object({ handled: Count });

/**
 * `unansweredHandled`: flags an unanswered question handled (✓ in the console's overview, or after
 * an FAQ entry is saved from it): every live turn `stats` groups under it (same normalized text,
 * same language, router outcome `offtopic`), not flagged yet, in one store step
 * (`ai_turn_unanswered_handled`). Returns how many; 0 when none is left (already handled, or
 * purged). They leave `stats`' `unanswered`; a visitor asking it again is a new turn, so it comes
 * back, counted from there.
 */
function unansweredHandled<P>(): AIAdminOperation<P> {
  return defineAdminOperation({
    name: 'unansweredHandled',
    inputSchema: UnansweredHandledInputSchema,
    outputSchema: UnansweredHandledOutputSchema,
    write: true,
    task: 'review',
    run: async (input, ctx) => ({
      resultType: 'complete',
      structuredContent: { handled: await ctx.stores.turns.markHandled(input.text, input.language) },
    }),
  });
}

/** The KPI counts of a period (`stats`, current and previous). */
const StatsCountFields = {
  conversations: Count,
  calls: Count,
  routes: Count,
  errors: Count,
  ratingsUp: Count,
  ratingsDown: Count,
};

const StatsInputSchema = v.object({ days: Days });

const StatsOutputSchema = v.object({
  since: IsoDateTime,
  until: IsoDateTime,
  ...StatsCountFields,
  openReports: Count,
  previous: v.object({ since: IsoDateTime, until: IsoDateTime, ...StatsCountFields }),
  capabilities: v.array(v.object({ capability: Name, calls: Count, errors: Count })),
  outcomes: v.array(v.object({ outcome: v.picklist(AI_ROUTER_OUTCOMES), count: Count })),
  unanswered: v.array(
    v.object({ text: v.string(), count: Count, lastAt: IsoDateTime, contextId: Uuid, language: Language })
  ),
});

/**
 * `stats`: the overview of the last `days` days ([`since`, `until`): `until` is now), from the
 * turn log (`ai_turn_stats`, `ai_turn_unanswered`). KPIs: conversations, calls, typed messages,
 * errors (calls not answered 200), thumbs up and down; the same for the `previous` period of
 * equal length (the trend); `openReports` (waiting for a reply now, not per period). Calls and
 * errors per capability, typed messages per router outcome, and `unanswered`: the visitor's texts
 * the router answered `offtopic`, grouped by the text normalized (case, spaces), with
 * the latest wording, count, last time, conversation and language, most frequent first, at most
 * 50: what to add to the FAQ (in that language) or the scope. A question flagged handled
 * (`unansweredHandled`) is left out until it is asked again.
 */
function stats<P>(): AIAdminOperation<P> {
  return defineAdminOperation({
    name: 'stats',
    inputSchema: StatsInputSchema,
    outputSchema: StatsOutputSchema,
    write: false,
    task: 'review',
    run: async (input, ctx) => {
      const until = ctx.now().toISOString();
      const since = sinceDays(ctx, input.days);
      const before = sinceDays(ctx, 2 * input.days);
      const [current, previous, unanswered, openReports] = await Promise.all([
        ctx.stores.turns.stats(since, until),
        ctx.stores.turns.stats(before, since),
        ctx.stores.turns.unanswered(since, until, UNANSWERED_MAX),
        ctx.stores.reports.openCount(),
      ]);
      const { capabilities, outcomes, ...counts } = current;
      const { capabilities: _capabilities, outcomes: _outcomes, ...previousCounts } = previous;
      return {
        resultType: 'complete',
        structuredContent: {
          since,
          until,
          ...counts,
          openReports,
          previous: { since: before, until: since, ...previousCounts },
          capabilities: [...capabilities],
          outcomes: [...outcomes],
          unanswered: [...unanswered],
        },
      };
    },
  });
}

/** Who a condition is for, over the personas: those it holds for, those whose preset leaves it open, and the facts it then depends on. */
function personaAudiences(
  when: When | undefined,
  personas: readonly AIPersona[]
): { audiences: string[]; undecided: string[]; dependsOn: string[] } {
  const audiences: string[] = [];
  const undecided: string[] = [];
  const dependsOn = new Set<string>();
  for (const persona of personas) {
    const holds = whenSettledFor(when, persona.facts);
    if (holds === true) audiences.push(persona.id);
    else if (holds === null && when) {
      undecided.push(persona.id);
      for (const fact of whenFacts(when))
        if (!Object.hasOwn(persona.facts, fact)) dependsOn.add(fact);
    }
  }
  return { audiences, undecided, dependsOn: [...dependsOn] };
}

/** The text key of a fact's condition in words (`FactDeclaration.condition`); an undeclared fact fails loud. */
function factCondition<P>(ctx: Pick<AIAdminContext<P>, 'ai'>, fact: string): string {
  const condition = ctx.ai.factConditions.get(fact);
  if (condition === undefined) throw new Error(`fact "${fact}" is not declared`);
  return condition;
}

/** A JSON Schema 2020-12 document, as `list` and `describe` give a capability's. */
const JsonSchemaField = v.record(v.string(), v.unknown());

const BotCapabilitiesInputSchema = v.object({ days: Days, ...PageInputFields });

const BotCapabilitiesOutputSchema = v.object({
  personas: v.array(PersonaLabelSchema),
  canTest: v.boolean(),
  canReply: v.boolean(),
  canSyncFaq: v.boolean(),
  capabilities: v.array(
    v.object({
      name: Name,
      origin: v.picklist(AI_CAPABILITY_ORIGINS),
      verb: v.nullable(v.picklist(AI_ENTITY_VERBS)),
      table: v.nullable(Name),
      tableTitle: v.nullable(v.string()),
      title: v.string(),
      description: v.nullable(v.string()),
      browser: v.boolean(),
      startedBy: v.array(v.picklist(AI_STARTS)),
      readOnly: v.boolean(),
      destructive: v.boolean(),
      openWorld: v.boolean(),
      when: v.nullable(v.string()),
      audiences: v.array(Name),
      undecided: v.array(Name),
      dependsOn: v.array(v.string()),
      conditions: v.array(v.string()),
      enabled: v.object({ draft: v.boolean(), published: v.boolean() }),
      approval: v.object({
        draft: v.picklist(AI_APPROVAL_MODES),
        published: v.picklist(AI_APPROVAL_MODES),
        draftSource: v.picklist(AI_APPROVAL_SOURCES),
        publishedSource: v.picklist(AI_APPROVAL_SOURCES),
        code: v.picklist(AI_APPROVAL_MODES),
        manual: v.boolean(),
      }),
      calls: Count,
      errors: Count,
      inputSchema: JsonSchemaField,
      outputSchema: v.nullable(JsonSchemaField),
    })
  ),
  ...PageOutputFields,
});

/**
 * `botCapabilities`: every capability of the app (built-ins and its own, browser buttons and
 * those the chat never offers included), in the definition's order, one page; an entity verb is one row
 * per table it is opted in on (`name` `"<verb>.<table>"`, `verb`, `table`, `tableTitle`: the
 * entity's plural; its `when`, switch, approval and use the table's), never a row of its own.
 * Each row: who wrote it (`origin`: the framework's built-ins and entity verbs, else the app's),
 * its title and description
 * (rendered through the draft's texts, as `list` renders them), hints (read-only, destructive,
 * open world), its `when` as a formula and who it is for over the personas (`audiences`;
 * `undecided` with the facts it then `dependsOn`: a count or a cart no preset fixes, never
 * guessed; a persona whose set facts already make the `when` false, `can:pro` false in
 * `can:pro and orderCount > 0`, is settled, not undecided, as `whenSettledFor` answers;
 * `conditions`: those facts' conditions in words (`FactDeclaration.condition`), same order,
 * rendered as the title is), what starts it (`startedBy`),
 * whether it is on in the draft and the published settings, its effective approval mode
 * there (`approvalOf`) and where it comes from (the editor's setting, or the code), the code's
 * mode, and whether manual approval is possible (the capability defines `approval`), its calls
 * and errors over the last `days` days (the turn log, as `stats` counts it), and its input and
 * output JSON Schemas localized as `list` and `describe` give them (`outputSchema` null for a
 * browser button). `personas`: the ids `audiences` / `undecided` name, with their labels rendered:
 * the personas the console tests as. `canTest`: whether the caller may use test mode (`isTester`:
 * a person whose own facts pass `testers`). `canReply` / `canSyncFaq`: whether the app configured
 * the optional operations `reportReply` / `faqSync`. Switches are the draft's (`ai_bots`).
 */
function botCapabilities<P>(optional: { canReply: boolean; canSyncFaq: boolean }): AIAdminOperation<P> {
  return defineAdminOperation({
    name: 'botCapabilities',
    inputSchema: BotCapabilitiesInputSchema,
    outputSchema: BotCapabilitiesOutputSchema,
    write: false,
    task: 'review',
    run: async (input, ctx) => {
      const { draft, published: stored } = await ctx.stores.settings.read();
      const published = stored ?? DEFAULT_BOT_SETTINGS;
      const texts = await textsFor(ctx.ai, ctx.language, draft, ctx.frameworkTexts);
      const { capabilities: counted } = await ctx.stores.turns.stats(
        sinceDays(ctx, input.days),
        ctx.now().toISOString()
      );
      const used = new Map(counted.map((c) => [c.capability, c]));
      const personas = ctx.ai.definition.personas ?? [];
      const all = unitsOf(ctx).map((unit, order) => ({ order, unit }));
      const { rows, ...paging } = await readPage(
        input,
        async (page) => pageOf(all, page, 'order', (row) => [row.order, row.unit.name], true),
        (row) => ({ id: row.unit.name, orderBy: { order: row.order } })
      );
      return {
        resultType: 'complete',
        structuredContent: {
          personas: personas.map((persona) => ({ id: persona.id, label: texts.t(persona.label) })),
          canTest: await ctx.canTest(),
          ...optional,
          capabilities: rows.map(({ unit }) => {
            const { cap, table, approval } = unit;
            const card = capabilityCard(cap.spec, texts, true);
            const { annotations } = cap.spec;
            const when = table === null ? cap.spec.when : unit.when;
            const verb = table === null ? null : AI_ENTITY_VERBS.find((name) => name === cap.name);
            if (verb === undefined) throw new Error(`capability "${cap.name}" is over tables but no entity verb`);
            const inDraft = approvalOf(unit, draft);
            const inPublished = approvalOf(unit, published);
            const audiences = personaAudiences(when, personas);
            const off = (settings: BotSettings) => settings.disabled.includes(cap.name) || settings.disabled.includes(unit.name);
            return {
              name: unit.name,
              origin: cap.spec.origin,
              verb,
              table,
              tableTitle: table === null ? null : texts.t(`capability.${cap.name}.input.table.options.${table}`),
              title: table === null ? card.title : texts.t(`capability.${unit.name}.title`),
              description:
                (table === null ? card.description : texts.find(`capability.${unit.name}.description`)) ?? null,
              browser: cap.browser,
              startedBy: [...unit.startedBy],
              readOnly: annotations.readOnlyHint,
              destructive: annotations.destructiveHint,
              openWorld: annotations.openWorldHint,
              when: when ? describeWhen(when) : null,
              ...audiences,
              conditions: audiences.dependsOn.map((fact) => texts.t(factCondition(ctx, fact))),
              enabled: { draft: !off(draft), published: !off(published) },
              approval: {
                draft: inDraft.mode,
                published: inPublished.mode,
                draftSource: inDraft.source,
                publishedSource: inPublished.source,
                code: approval?.default ?? 'auto',
                manual: approval !== undefined,
              },
              calls: used.get(unit.name)?.calls ?? 0,
              errors: used.get(unit.name)?.errors ?? 0,
              inputSchema: card.inputSchema,
              outputSchema: card.outputSchema ?? null,
            };
          }),
          ...paging,
        },
      };
    },
  });
}


/** Longest text search (`botTexts`). */
const SEARCH_MAX = 200;
/** A text search, trimmed. */
const Search = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(SEARCH_MAX));


/** The capability a `capability.<name>.*` key belongs to, when the app has it. */
function capabilityOfKey<P>(ctx: Pick<AIAdminContext<P>, 'ai'>, key: string): string | null {
  const [root, name] = key.split('.');
  return root === 'capability' && name !== undefined && ctx.ai.get(name) ? name : null;
}

/**
 * The welcome each persona gets (the first variant whose `when` holds, as `list` picks it): in
 * `audiences` when every earlier variant is surely false for it; in `undecided` of each variant
 * it may get once an earlier one depends on a fact its preset does not set.
 */
function welcomeAudiences(
  variants: readonly { id: string; when?: When }[],
  personas: readonly AIPersona[]
): Map<string, { audiences: string[]; undecided: string[] }> {
  const reach = new Map(variants.map((w) => [w.id, { audiences: [] as string[], undecided: [] as string[] }]));
  for (const persona of personas) {
    let sure = true;
    for (const variant of variants) {
      const holds = whenSettledFor(variant.when, persona.facts);
      if (holds === false) continue;
      const at = reach.get(variant.id)!;
      if (holds === true && sure) {
        at.audiences.push(persona.id);
        break;
      }
      at.undecided.push(persona.id);
      if (holds === true) break;
      sure = false;
    }
  }
  return reach;
}

const TextValueSchema = v.object({
  language: Language,
  /** The text without override: the app's, else the framework's; null: none in this language. */
  default: v.nullable(v.string()),
  draft: v.nullable(v.string()),
  published: v.nullable(v.string()),
});

const BotTextsInputSchema = v.object({
  key: v.optional(Name),
  search: v.optional(Search),
  language: v.optional(Language),
  capability: v.optional(Name),
  overridden: v.optional(v.boolean()),
  missing: v.optional(Language),
  ...PageInputFields,
});

const BotTextsOutputSchema = v.object({
  texts: v.array(
    v.object({
      key: v.string(),
      capability: v.nullable(Name),
      code: v.nullable(v.string()),
      orphan: v.boolean(),
      overridden: v.boolean(),
      values: v.array(TextValueSchema),
    })
  ),
  ...PageOutputFields,
});

/**
 * `botTexts`: every text key some layer holds (framework `ai_<lang>.json`, the app's `messages`,
 * the code descriptions of its capabilities, the draft's and the published overrides), by key,
 * one page. Per language (`language`: that one; else the fallback and every language the app or
 * an override holds): the default (framework < app), the draft's and the published override.
 * `capability`: the capability a `capability.<name>.*` key belongs to; `code`: the code's
 * description used when no layer has the key; `orphan`: an override whose key no default layer
 * defines any more (flagged, never refused at read; publish refuses it). Filters: `key` (that one
 * key exactly), `search` (key, texts), `capability`, `overridden` (draft or published, in the
 * languages shown), `missing` (no default and no draft override in that language: the visitor
 * reads the fallback language). Edits are the draft's (`ai_bots`, its generated CRUD); the
 * defaults live in the app's server code, hence an operation, not a row read.
 */
function botTexts<P>(): AIAdminOperation<P> {
  return defineAdminOperation({
    name: 'botTexts',
    inputSchema: BotTextsInputSchema,
    outputSchema: BotTextsOutputSchema,
    write: false,
    task: 'words',
    run: async (input, ctx) => {
      const { draft, published } = await ctx.stores.settings.read();
      const layers = published ? [draft, published] : [draft];
      const defaults = textDefaults(ctx, layers, [input.language, input.missing]);
      const languages = input.language ? [input.language] : defaults.languages;
      const keys = new Set(defaults.keys);
      for (const layer of layers)
        for (const texts of Object.values(layer.texts))
          for (const key of Object.keys(texts)) keys.add(key);
      const override = (layer: BotSettings | null, key: string, language: string) =>
        (layer && own(own(layer.texts, language), key)) ?? null;
      const needle = input.search?.toLowerCase();
      const rows = [...keys]
        .filter(
          (key) =>
            (input.key === undefined || key === input.key) &&
            (input.missing === undefined ||
              (defaults.value(key, input.missing) === null && override(draft, key, input.missing) === null))
        )
        .map((key) => {
          const values = languages.map((language) => ({
            language,
            default: defaults.value(key, language),
            draft: override(draft, key, language),
            published: override(published, key, language),
          }));
          return {
            key,
            capability: capabilityOfKey(ctx, key),
            code: defaults.code.get(key) ?? null,
            orphan: !defaults.bases.has(textKeyBase(key)),
            overridden: values.some((value) => value.draft !== null || value.published !== null),
            values,
          };
        })
        .filter(
          (row) =>
            (input.capability === undefined || row.capability === input.capability) &&
            (input.overridden === undefined || row.overridden === input.overridden) &&
            (needle === undefined ||
              [row.key, row.code, ...row.values.flatMap((value) => [value.default, value.draft, value.published])].some(
                (text) => text?.toLowerCase().includes(needle)
              ))
        );
      const { rows: texts, ...paging } = await readPage(
        input,
        async (page) => pageOf(rows, page, 'key', (row) => [row.key, row.key], true),
        (row) => ({ id: row.key, orderBy: { key: row.key } })
      );
      return { resultType: 'complete', structuredContent: { texts, ...paging } };
    },
  });
}

const BotTextsSaveInputSchema = v.object({
  textEdits: v.array(v.object({ language: Language, key: Name, text: v.nullable(v.string()) })),
});

const SavedSchema = v.object({ saved: v.literal(true) });

/**
 * `botTextsSave`: merges text edits into the draft (`applyTextEdits`), the rest of the draft
 * untouched: how an admin of a tenant changes the wording without the right to write the draft
 * itself (`ai_bots.draft`, its CRUD).
 */
function botTextsSave<P>(): AIAdminOperation<P> {
  return defineAdminOperation({
    name: 'botTextsSave',
    inputSchema: BotTextsSaveInputSchema,
    outputSchema: SavedSchema,
    write: true,
    task: 'words',
    run: async (input, ctx) => {
      const { draft } = await ctx.stores.settings.read();
      await ctx.stores.settings.saveDraft({ ...draft, texts: applyTextEdits(draft.texts, input.textEdits) });
      return { resultType: 'complete', structuredContent: { saved: true as const } };
    },
  });
}

const ScriptButtonSchema = v.object({
  name: Name,
  arguments: v.record(v.string(), v.unknown()),
  /** Text key of its label; null: the target's title. */
  title: v.nullable(v.string()),
  /** The label, rendered (null: no text has its key). */
  label: v.nullable(v.string()),
  /** The faq entry it opens (`faq` buttons). */
  entry: v.nullable(v.string()),
  broken: v.nullable(v.picklist(AI_BROKEN_TARGETS)),
});

/** A button list as the code has it and as the draft and the published settings replace it (null: not replaced). */
const LayeredButtonFields = {
  code: v.array(ScriptButtonSchema),
  draft: v.nullable(v.array(ScriptButtonSchema)),
  published: v.nullable(v.array(ScriptButtonSchema)),
};

const FactValueSchema = v.nullable(v.union([v.string(), v.number(), v.boolean()]));

const BotScriptInputSchema = v.object({});

const BotScriptOutputSchema = v.object({
  personas: v.array(v.object({ ...PersonaLabelSchema.entries, facts: v.record(v.string(), FactValueSchema) })),
  welcome: v.array(
    v.object({
      id: Name,
      when: v.nullable(v.string()),
      text: v.string(),
      audiences: v.array(Name),
      undecided: v.array(Name),
      ...LayeredButtonFields,
    })
  ),
  scope: v.object(LayeredButtonFields),
  cards: v.array(
    v.object({
      table: Name,
      title: v.string(),
      buttons: v.array(v.object({ ...ScriptButtonSchema.entries, fields: v.record(v.string(), v.string()) })),
    })
  ),
  entries: v.array(
    v.object({
      language: Language,
      key: Name,
      question: v.string(),
      answer: v.string(),
      permission: v.nullable(Name),
      feeder: v.picklist(AI_ENTRY_FEEDERS),
      editable: v.boolean(),
      buttons: v.array(ScriptButtonSchema),
    })
  ),
  checks: v.object({
    brokenButtons: v.array(
      v.object({
        at: v.string(),
        name: Name,
        entry: v.nullable(v.string()),
        broken: v.picklist(AI_BROKEN_TARGETS),
      })
    ),
    unknownWelcome: v.array(v.object({ id: Name, layer: v.picklist(AI_SETTINGS_LAYERS) })),
  }),
});

/**
 * `botScript`: the bot's paths as data. The personas (`defineAI` `personas`); the welcome
 * variants in order (id, `when` as a formula, text key, the personas that get it or may get it,
 * its buttons as the code has them and as the draft and the published settings replace them);
 * the scope buttons, the same way; each table's card buttons (`card.actions`, code only: its title,
 * each button with the row fields it takes); the faq entries (live and stored, every language: those a
 * button reaches, and every app or editor entry) with their question and answer as stored (a text
 * key or the text), permission, buttons and `feeder` (`app`: the code's live entries, `editor`,
 * `crawl`); `editable`: an editor entry (the crawl's is its feeder's). An entry no button reaches
 * is no problem: typed questions reach every entry. Checks: `brokenButtons` (a target
 * that does not exist, in any layer: a capability the app lacks, a faq entry neither live nor
 * stored; or a capability `button` does not start), `unknownWelcome` (an override of a variant the code no longer has: never applied).
 * Labels are rendered through the draft's texts. Edits are the draft's (`ai_bots`: `welcome`,
 * `scope`) and the faq entries' (`ai_faq_entries`), through their generated CRUD; the paths of the
 * code live in the app's server code, hence an operation.
 */
function botScript<P>(): AIAdminOperation<P> {
  return defineAdminOperation({
    name: 'botScript',
    inputSchema: BotScriptInputSchema,
    outputSchema: BotScriptOutputSchema,
    write: false,
    task: 'words',
    run: async (_input, ctx) => {
      const { draft, published } = await ctx.stores.settings.read();
      const texts: Texts = await textsFor(ctx.ai, ctx.language, draft, ctx.frameworkTexts);
      const targets = await buttonTargets(ctx);
      const { welcome, scope = [], personas = [] } = ctx.ai.definition;
      const cards = new Map<string, { title: string; actions: readonly CardAction[] }>();
      for (const cap of ctx.ai.capabilities)
        for (const [table, spec] of Object.entries(cap.spec.tables ?? {}))
          if (spec.actions?.length && !cards.has(table))
            cards.set(table, {
              title: texts.t(`capability.${cap.name}.input.table.options.${table}`),
              actions: spec.actions,
            });
      const brokenButtons: { at: string; name: string; entry: string | null; broken: BrokenTarget }[] = [];
      const buttons = (actions: readonly Action[], at: string) =>
        actions.map((action, i) => {
          const broken = targets.broken(action);
          const entry = action.name === FAQ_CAPABILITY ? entryOf(action) : null;
          if (broken) brokenButtons.push({ at: `${at}.${i}`, name: action.name, entry, broken });
          return {
            name: action.name,
            arguments: { ...action.arguments },
            title: action.title ?? null,
            label: texts.find(action.title ?? `capability.${action.name}.title`) ?? null,
            entry,
            broken,
          };
        });
      const layered = (
        at: string,
        code: readonly Action[],
        replaced: (settings: BotSettings) => readonly Action[] | null | undefined
      ) => {
        const draftActions = replaced(draft);
        const publishedActions = published && replaced(published);
        return {
          code: buttons(code, `${at}.code`),
          draft: draftActions ? buttons(draftActions, `${at}.draft`) : null,
          published: publishedActions ? buttons(publishedActions, `${at}.published`) : null,
        };
      };

      const reach = welcomeAudiences(welcome, personas);
      const variantIds = new Set(welcome.map((variant) => variant.id));
      const unknownWelcome = [
        ...Object.keys(draft.welcome ?? {}).map((id) => ({ id, layer: 'draft' as const })),
        ...Object.keys(published?.welcome ?? {}).map((id) => ({ id, layer: 'published' as const })),
      ].filter(({ id }) => !variantIds.has(id));

      const effective = scriptOf(ctx.ai, draft);
      const byKey = new Map<string, ScriptEntry[]>();
      for (const entry of targets.entries) byKey.set(entry.key, [...(byKey.get(entry.key) ?? []), entry]);
      const reached = new Set<string>();
      const pending: Action[] = [
        ...effective.welcome.flatMap((variant) => variant.actions ?? []),
        ...effective.scope,
        ...[...cards.values()].flatMap((card) => card.actions),
      ];
      for (let action = pending.pop(); action !== undefined; action = pending.pop()) {
        const key = action.name === FAQ_CAPABILITY ? entryOf(action) : null;
        if (key === null || reached.has(key)) continue;
        reached.add(key);
        for (const entry of byKey.get(key) ?? []) pending.push(...entry.actions);
      }
      const listed = targets.entries.filter(
        (entry) => reached.has(entry.key) || entry.feeder !== 'crawl'
      );

      return {
        resultType: 'complete',
        structuredContent: {
          personas: personas.map((persona) => ({
            id: persona.id,
            label: texts.t(persona.label),
            facts: { ...persona.facts },
          })),
          welcome: welcome.map((variant) => ({
            id: variant.id,
            when: variant.when ? describeWhen(variant.when) : null,
            text: variant.text,
            ...reach.get(variant.id)!,
            ...layered(`welcome.${variant.id}`, variant.actions ?? [], (settings) =>
              own(settings.welcome, variant.id)
            ),
          })),
          scope: layered('scope', scope, (settings) => settings.scope),
          cards: [...cards].map(([table, card]) => ({
            table,
            title: card.title,
            buttons: buttons(card.actions, `cards.${table}`).map((button, i) => ({
              ...button,
              fields: { ...card.actions[i]!.fields },
            })),
          })),
          entries: listed.map((entry) => ({
            language: entry.language,
            key: entry.key,
            question: entry.question,
            answer: entry.answer,
            permission: entry.permission,
            feeder: entry.feeder,
            editable: entry.feeder === 'editor',
            buttons: buttons(entry.actions, `entries.${entry.language}.${entry.key}`),
          })),
          checks: {
            brokenButtons,
            unknownWelcome,
          },
        },
      };
    },
  });
}


/** What only the app gives the admin function. */
export interface AIAdminOptions<P> {
  /** How report replies are mailed (`reportReply`). Absent: no `reportReply` operation (404). */
  reportReply?: AIReportReplyOptions<P>;
  /** The site's sitemap the FAQ crawl reads (`faqSync`). Absent: no `faqSync` operation (404). */
  faqSync?: AIFaqSyncOptions;
}

/** The operations of the admin function, by name. */
export type AIAdminOperations<P> = ReadonlyMap<string, AIAdminOperation<P>>;

/**
 * The operations of the admin function for one app: every one of `AI_ADMIN_OPERATIONS`, but
 * `reportReply` only when the app says how replies are mailed, `faqSync` only when it gives its
 * sitemap.
 *
 * @param o - The app's report mail and sitemap
 * @returns The operations, by name
 *
 * @example
 * ```typescript
 * const operations = aiAdminOperations({ reportReply: { mail: { email, addresses } } });
 * ```
 */
export function aiAdminOperations<P>(o: AIAdminOptions<P> = {}): AIAdminOperations<P> {
  const operations: AIAdminOperation<P>[] = [
    botSettingsPublish<P>(),
    botSettingsRestore<P>(),
    approve<P>(),
    refuse<P>(),
    ...(o.reportReply ? [reportReply(o.reportReply)] : []),
    unansweredHandled<P>(),
    ...(o.faqSync ? [faqSync<P>(o.faqSync)] : []),
    stats<P>(),
    botCapabilities<P>({ canReply: o.reportReply !== undefined, canSyncFaq: o.faqSync !== undefined }),
    botTexts<P>(),
    botTextsSave<P>(),
    botTextsPublish<P>(),
    botScript<P>(),
  ];
  return new Map(operations.map((operation) => [operation.name, operation]));
}


/**
 * Every operation's schemas have exactly the shape of their wire types in `@donotdev/core`
 * (`types/src/ai/admin.ts`): a field added, removed, made optional or retyped on either side
 * fails the typecheck here. Inputs as a client sends them (`InferInput`: a field with a server
 * default is optional), outputs as returned.
 */
type _AdminOperationWire = [
  Expect<SameShape<v.InferInput<typeof BotSettingsPublishInputSchema>, BotSettingsPublishInput>>,
  Expect<SameShape<v.InferOutput<typeof PublishOutputSchema>, PublishResult>>,
  Expect<SameShape<v.InferInput<typeof BotSettingsRestoreInputSchema>, BotSettingsRestoreInput>>,
  Expect<SameShape<v.InferOutput<typeof RestoreOutputSchema>, RestoreResult>>,
  Expect<SameShape<v.InferInput<typeof TaskInputSchema>, ApprovalDecisionInput>>,
  Expect<SameShape<v.InferOutput<typeof SettledSchema>, ApprovalSettled>>,
  Expect<SameShape<v.InferInput<typeof ReportReplyInputSchema>, ReportReplyInput>>,
  Expect<SameShape<v.InferOutput<typeof ReportRepliedSchema>, ReportReplied>>,
  Expect<SameShape<v.InferInput<typeof UnansweredHandledInputSchema>, UnansweredHandledInput>>,
  Expect<SameShape<v.InferOutput<typeof UnansweredHandledOutputSchema>, UnansweredHandledResult>>,
  Expect<SameShape<v.InferOutput<typeof FaqSyncedSchema>, FaqSynced>>,
  Expect<SameShape<v.InferInput<typeof StatsInputSchema>, StatsInput>>,
  Expect<SameShape<v.InferOutput<typeof StatsOutputSchema>, BotStats>>,
  Expect<SameShape<v.InferInput<typeof BotCapabilitiesInputSchema>, BotCapabilitiesInput>>,
  Expect<SameShape<v.InferOutput<typeof BotCapabilitiesOutputSchema>, BotCapabilitiesPage>>,
  Expect<SameShape<v.InferInput<typeof BotTextsInputSchema>, BotTextsInput>>,
  Expect<SameShape<v.InferOutput<typeof BotTextsOutputSchema>, BotTextsPage>>,
  Expect<SameShape<v.InferInput<typeof BotTextsSaveInputSchema>, BotTextsSaveInput>>,
  Expect<SameShape<v.InferOutput<typeof SavedSchema>, SavedResult>>,
  Expect<SameShape<v.InferOutput<typeof BotScriptOutputSchema>, BotScript>>,
];
