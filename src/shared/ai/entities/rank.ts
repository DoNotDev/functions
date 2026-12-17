// packages/functions/src/shared/ai/entities/rank.ts

/**
 * @fileoverview The entity verb `search`'s reading of a typed text: criteria, text rank, Jev scores
 * @description `search(table, text)` picks the rows worth scoring, then ranks them (owner decision
 * D6, 2026-12-14), so its cost does not grow with the table:
 *   1. the port reads the rows the table offers, at most `AI_LIMITS.SEARCH_READ_MAX`; none: Jev is
 *      not asked;
 *   2. only when more than `AI_LIMITS.SEARCH_SCORED_MAX` are read, ONE Jev request reads the typed
 *      text's criteria over the table's choice fields (`EntityFields.choices`): per option a
 *      `noul` « does the state ask for it? » ({@link buildCriteriaRequest}); the options asked
 *      become filters ({@link criteriaFilters}: `in` for a select or radio, `array-contains-any`
 *      for a multiselect, the field's `filter.wildcard` value matching any criterion). A table
 *      longer than one read is read again under the criteria on fields every row fills (a
 *      required select or radio);
 *   3. those meeting the most criteria, then those sharing the most words with the typed text, are
 *      kept ({@link rowsToScore}). A criterion is a guess (a night cream read as a « Treatment »
 *      while the table files it under « Moisturising »): it orders the rows, it never drops one,
 *      or a wrong guess would answer « nothing found » over rows that fit;
 *   4. ONE Jev request scores those on {@link SEARCH_FIT_LEVELS} ({@link buildScoreRequest}),
 *      and the rows at or above the cut come back best first ({@link rankRows}), with the best
 *      group among the rows the chat window shows when the table groups ({@link searchGroup}).
 *      With the table's `exclude` field, the same request asks a gate « does the state name
 *      something to avoid? » and, per row whose field holds a text, « does this row's field
 *      contain what the state names to avoid? »: such a row is dropped, and a row whose field is
 *      unknown is dropped when the gate fires (an allergy is never guessed).
 * The Jev state is the text typed for this search, alone: a score reads one text, it does not
 * follow a conversation (owner 2026-12-16). Jev never writes text: it only answers the questions.
 *
 * @version 0.2.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import type { JevQuestion, JevRequest, JevResponse } from '@donotdev/core/server';

import type { ChoiceField } from './fields.js';
import type { EntityFilter, EntityRow } from './port.js';

/** Fit scale Jev scores each row on, lowest first: a row's score is the index (0 to 4). */
export const SEARCH_FIT_LEVELS = [
  'Unsuitable',
  'Weak fit',
  'Acceptable',
  'Good fit',
  'Excellent fit',
] as const;

/** The key of a `search` card holding Jev's score of the row, as Jev gave it (the app words it). */
export const SEARCH_SCORE_KEY = 'searchScore';

/** Defaults and bounds of `search`. */
export const SEARCH = {
  /** Fit level a row must reach: `Acceptable`. */
  CUT: 2,
  /** A criterion answer (Jev `noul`) at or above this asks for the option. */
  CRITERION_MIN: 0.5,
  /** An exclusion answer (Jev `noul`) at or above this drops the row (or, for the gate, names one). */
  EXCLUDE_MIN: 0.5,
  /** What the exclusion gate looks for in the visitor's texts. */
  AVOID: 'something to avoid (an allergy, an intolerance, an ingredient or a material the visitor does not want)',
  /**
   * A request over this many characters is sent with Jev's long-context header (262k tokens
   * instead of 64k): about 50k tokens at 4 characters per token, a margin under the default since
   * row texts (ingredient lists, many short words) tokenise denser than prose.
   */
  LONG_CONTEXT_CHARS: 200_000,
} as const;

/** How Jev reads one table: the subject of the visitor's texts and the fit question. */
export interface SearchSubject {
  /** E.g. `'The visitor describes the Products they look for'`. */
  subject: string;
  /** E.g. `'How well does this Product fit what the visitor describes?'`. */
  question: string;
}

/** A choice field with the label Jev reads of it and of each option (the fallback language's). */
export interface LabelledChoice extends ChoiceField {
  label: string;
}

/** Id of the criterion question of option `o` of choice field `f` (ids stay opaque to Jev). */
export const criterionId = (f: number, o: number) => `criterion_${f}_${o}`;
/** Id of the fit question of the row at `index`. */
export const fitId = (index: number) => `fit_${index}`;
/** Id of the exclusion question of the row at `index`. */
export const excludeId = (index: number) => `exclude_${index}`;
/** Id of the exclusion gate: do the texts name something to avoid at all. */
export const SEARCH_GATE_ID = 'exclude_named';

/** The table's exclusion field as Jev reads it: its label, and each scored row's value (null: unknown). */
export interface SearchExclusion {
  label: string;
  values: readonly (string | null)[];
}

/**
 * The Jev state: the visitor's text under the table's subject, verbatim.
 *
 * @param subject - {@link SearchSubject.subject}
 * @param text - The text typed for this search
 * @returns Jev state
 */
export function buildSearchState(subject: string, text: string): Record<string, string> {
  return { [`${subject} (verbatim)`]: text };
}

/**
 * Step 2's Jev request: per option of each choice field, a `noul` « does the state ask for it? ».
 * Null when the table has no choice field.
 *
 * @param model - Jev model
 * @param subject - The table's subject
 * @param choices - The table's choice fields, labelled
 * @param text - The visitor's text
 * @returns The request, or null
 */
export function buildCriteriaRequest(
  model: string,
  subject: SearchSubject,
  choices: readonly LabelledChoice[],
  text: string
): JevRequest | null {
  const questions: Record<string, JevQuestion> = {};
  choices.forEach((choice, f) =>
    choice.options.forEach((option, o) => {
      questions[criterionId(f, o)] = {
        type: 'noul',
        instructions: `Does the state ask for ${choice.label}: ${option.label}?`,
        criteria: {
          true: `The state asks for ${choice.label}: ${option.label}, or something that only it gives`,
          false: `The state does not ask for ${choice.label}: ${option.label}, or says nothing of ${choice.label}`,
        },
      };
    })
  );
  if (Object.keys(questions).length === 0) return null;
  return { model, state: buildSearchState(subject.subject, text), questions };
}

function answerOf(response: JevResponse, id: string, type: 'score' | 'noul'): number {
  const answer = response.answers[id];
  if (answer?.type !== type) throw new Error(`Jev answer ${id} is missing or not a ${type}`);
  return answer.type === 'score' ? answer.score : (answer as { noul: number }).noul;
}

/**
 * The filters of the options asked (step 1's answers): per choice field with at least one, `in`
 * (a select, a radio) or `array-contains-any` (a multiselect) over the options asked and the
 * field's wildcard; a field none was asked of filters nothing.
 *
 * @param choices - The choice fields, in the request's order
 * @param response - Validated Jev response
 * @returns The filters
 */
export function criteriaFilters(choices: readonly ChoiceField[], response: JevResponse): EntityFilter[] {
  return choices.flatMap((choice, f) => {
    const asked = choice.options
      .filter((_, o) => answerOf(response, criterionId(f, o), 'noul') >= SEARCH.CRITERION_MIN)
      .map((option) => option.value);
    if (asked.length === 0) return [];
    const value = choice.wildcard === undefined ? asked : [...asked, choice.wildcard];
    return [{ field: choice.name, op: choice.multiple ? 'array-contains-any' : 'in', value }];
  });
}

/**
 * How many of the criteria a row meets: in each field it holds one of the values asked, or
 * nothing (unknown: never counted against it).
 *
 * @param row - A row read
 * @param criteria - Filters of {@link criteriaFilters}
 * @returns The count
 */
export function criteriaMet(row: EntityRow, criteria: readonly EntityFilter[]): number {
  return criteria.filter(({ field, value }) => {
    const held = [row[field]].flat().filter((item) => item !== null && item !== undefined && item !== '');
    return held.length === 0 || held.some((item) => (value as readonly unknown[]).includes(item));
  }).length;
}

/** The words of a text, lower-cased (letters and digits, two or more). */
function wordsOf(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []);
}

/**
 * Step 3: the `max` rows to score, best first: those meeting the most criteria, then those whose
 * readable text holds the most distinct words of the visitor's text (ties keep the port's
 * order). Rows within `max` come back as they are.
 *
 * @param rows - The rows read, in the port's order
 * @param textOf - A row's readable text
 * @param text - The visitor's text
 * @param criteria - Filters of {@link criteriaFilters}
 * @param max - Rows kept
 * @returns At most `max` rows
 */
export function rowsToScore(
  rows: readonly EntityRow[],
  textOf: (row: EntityRow) => string,
  text: string,
  criteria: readonly EntityFilter[],
  max: number
): EntityRow[] {
  if (rows.length <= max) return [...rows];
  const asked = wordsOf(text);
  return rows
    .map((row, index) => {
      const words = wordsOf(textOf(row));
      let found = 0;
      for (const word of asked) if (words.has(word)) found++;
      return { row, index, found, met: criteriaMet(row, criteria) };
    })
    .sort((a, b) => b.met - a.met || b.found - a.found || a.index - b.index)
    .slice(0, max)
    .map(({ row }) => row);
}

/**
 * Step 4's Jev request: per row a `score` question over {@link SEARCH_FIT_LEVELS}; with an
 * exclusion, one `noul` gate and, per row whose value is a text, a `noul`.
 *
 * @param model - Jev model
 * @param subject - The table's subject and fit question
 * @param rowTexts - What Jev reads of each row, in order
 * @param text - The visitor's text
 * @param exclusion - The table's exclusion field and the rows' values, in order
 * @returns The Jev request
 */
export function buildScoreRequest(
  model: string,
  subject: SearchSubject,
  rowTexts: readonly string[],
  text: string,
  exclusion?: SearchExclusion
): JevRequest {
  const questions: Record<string, JevQuestion> = {};
  const avoid = SEARCH.AVOID;
  if (exclusion)
    questions[SEARCH_GATE_ID] = {
      type: 'noul',
      instructions: `Does the state name ${avoid}?`,
      criteria: {
        true: `The state names ${avoid}`,
        false: `The state names nothing of the kind: ${avoid}`,
      },
    };
  rowTexts.forEach((rowText, index) => {
    questions[fitId(index)] = {
      type: 'score',
      instructions: `${rowText}\n\n${subject.question}`,
      criteria: SEARCH_FIT_LEVELS,
    };
    const value = exclusion?.values[index];
    if (exclusion && typeof value === 'string')
      questions[excludeId(index)] = {
        type: 'noul',
        instructions: `${exclusion.label} of this row: ${value}\n\nDoes the state name ${avoid} that this row's ${exclusion.label} contains?`,
        criteria: {
          true: `The state names ${avoid}, and this row's ${exclusion.label} contains it or a close derivative`,
          false: `The state names nothing of the kind, or this row's ${exclusion.label} does not contain it`,
        },
      };
  });
  return { model, state: buildSearchState(subject.subject, text), questions };
}

/** A row with its fit score. */
export interface ScoredRow {
  row: EntityRow;
  score: number;
}

/**
 * The rows at or above the cut that are not excluded, best first: score descending, then the
 * order they were scored in (the text rank's). Excluded: an exclusion answer at or above
 * `SEARCH.EXCLUDE_MIN`; a row without a value when the gate is at or above it.
 *
 * @param rows - The rows scored, in the request's order
 * @param request - The score request ({@link buildScoreRequest}: which exclusion questions it asked)
 * @param response - Validated Jev response
 * @returns Every eligible row, ranked
 */
export function rankRows(rows: readonly EntityRow[], request: JevRequest, response: JevResponse): ScoredRow[] {
  const gated = Object.hasOwn(request.questions, SEARCH_GATE_ID);
  const named = gated && answerOf(response, SEARCH_GATE_ID, 'noul') >= SEARCH.EXCLUDE_MIN;
  return rows
    .map((row, index) => {
      const asked = Object.hasOwn(request.questions, excludeId(index));
      const excluded = asked ? answerOf(response, excludeId(index), 'noul') >= SEARCH.EXCLUDE_MIN : named;
      return { row, index, excluded, score: answerOf(response, fitId(index), 'score') };
    })
    .filter((entry) => !entry.excluded && entry.score >= SEARCH.CUT)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ row, score }) => ({ row, score }));
}

/**
 * The best group among the eligible rows (their value of the table's `group` reference field):
 * the highest sum of its best `shown` scores (a tie goes to the group whose best row ranks
 * first), kept only when it holds more than half of the rows the chat window shows (owner
 * 2026-12-09: a brand above two products of another of three read as a contradiction).
 *
 * @param ranked - Eligible rows, ranked
 * @param groupOf - A row's group id (its reference value), or null
 * @param shown - Scores summed per group, and the rows the chat window shows
 * @returns The group id, or null
 */
export function searchGroup(
  ranked: readonly ScoredRow[],
  groupOf: (row: EntityRow) => string | null,
  shown: number
): string | null {
  const groups = new Map<string, number[]>();
  for (const { row, score } of ranked) {
    const id = groupOf(row);
    if (id === null) continue;
    const scores = groups.get(id);
    if (scores) scores.push(score);
    else groups.set(id, [score]);
  }
  let best: string | null = null;
  let bestSum = Number.NEGATIVE_INFINITY;
  for (const [id, scores] of groups) {
    // `ranked` is best first: a group's first `shown` scores are its best
    const sum = scores.slice(0, shown).reduce((total, s) => total + s, 0);
    if (sum > bestSum) {
      best = id;
      bestSum = sum;
    }
  }
  if (best === null) return null;
  const first = ranked.slice(0, shown);
  const held = first.filter(({ row }) => groupOf(row) === best).length;
  return held * 2 > first.length ? best : null;
}
