// packages/functions/src/shared/ai/capabilities/agents.ts

/**
 * @fileoverview What the app tells AI agents in public: its MCP server and what a connected agent can do
 * @description `GET ai/agents?language=` (decision `2026-12-14-agent-access`, D1): the public
 * summary the site's llms.txt shows under « For AI agents » (the Next build writes the route,
 * `@donotdev/core/next` `buildLlmsTxt`), read at request time so the capabilities' texts stay the
 * server's. It answers only with `mcp` set (the MCP server's `resource`, so the site checks its
 * own URL against it). An agent always acts for a signed-in account with exactly its rights:
 * the summary lists what such an account may have an agent do, never more. A capability is in it
 * when it is a server capability (no browser button, not the chat's own: `chatOnly`), not
 * disabled by the editor, not person-only (an agent cannot call it), and its `when` holds (a
 * capability over tables: and one of its tables' on), or depends only on a caller fact no preset
 * fixes (a count), for an account that is signed in and not an admin: each of the app's personas
 * holding `can:signed-in` and not `can:admin`, or, without personas, a signed-in account whose
 * other permissions are unknown (a `when` naming one is left out: never guessed). So an
 * admin-only capability, its name and texts are never published. Each one comes with its
 * title, description and the personas it is for (their labels, rendered): who gets an account
 * that can use it, and `accounts`: those personas with their label and how a person gets that
 * account (`AIPersona.access`, rendered), what the llms.txt prints. Capability names, schemas and whens are not published (the agent reads its
 * tools from MCP `tools/list` once connected).
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import { AI_DEFAULT_PERMISSIONS } from '@donotdev/core/server';
import type { FactValue, When } from '@donotdev/core/server';

import { capabilityUnits } from './define.js';
import type { AIPersona, AIRegistry } from './define.js';
import type { Texts } from './translate.js';
import { whenFacts, whenSettledFor } from './when.js';

/** The fact of a permission (`can:<permission>`). */
const can = (permission: string) => `can:${permission}`;

/** One capability as the public summary gives it. */
export interface AgentCapability {
  /** Its title, in the request language */
  title: string;
  /** Its description, when it has one */
  description?: string;
  /** Labels of the personas it is for (empty: any signed-in account; the app declares no personas) */
  audiences: string[];
}

/** An account type an agent may act for, as the public summary names it. */
export interface AgentAccountSummary {
  /** The persona's label, in the request language */
  label: string;
  /** How a person gets this account type (`AIPersona.access`), rendered; absent when the persona has none */
  access?: string;
}

/** The body of `GET ai/agents`. */
export interface AgentsSummary {
  /** The MCP server's public URL (`createAIFunction` `mcp.resource`) */
  resource: string;
  /** The account types an agent may act for, in persona order (none without personas) */
  accounts: AgentAccountSummary[];
  /** What a connected agent can do, in definition order */
  capabilities: AgentCapability[];
}

/** An account an agent may act for: a preset of facts, with its label (none without personas). */
interface AgentAccount {
  label: string | null;
  access: string | null;
  facts: Readonly<Record<string, FactValue>>;
}

/**
 * The accounts an agent may act for: the app's personas signed in and not admin; without
 * personas, a signed-in non-admin account whose other facts are unknown.
 */
function agentAccounts(personas: readonly AIPersona[] | undefined, texts: Texts): AgentAccount[] {
  const signedIn = can(AI_DEFAULT_PERMISSIONS.SIGNED_IN);
  const admin = can(AI_DEFAULT_PERMISSIONS.ADMIN);
  if (!personas || personas.length === 0)
    return [{ label: null, access: null, facts: { [signedIn]: true, [admin]: false } }];
  return personas
    .filter((persona) => persona.facts[signedIn] === true && persona.facts[admin] !== true)
    .map((persona) => ({
      label: texts.t(persona.label),
      access: persona.access === undefined ? null : texts.t(persona.access),
      facts: persona.facts,
    }));
}

/**
 * What an agent is told once, about the accounts it may act for: one `<label>: <access>` line per
 * signed-in, non-admin persona that has an `access` text (how a person gets that account type).
 * The same for every caller. Admin personas never appear.
 *
 * @param ai - The AI registry
 * @param texts - The texts to render the labels and access texts with
 * @returns The lines joined by newlines; undefined when no persona has an `access` text
 */
export function agentInstructions<P>(ai: AIRegistry<P>, texts: Texts): string | undefined {
  const lines = agentAccounts(ai.definition.personas, texts).flatMap((account) =>
    account.label !== null && account.access !== null ? [`${account.label}: ${account.access}`] : []
  );
  return lines.length > 0 ? lines.join('\n') : undefined;
}

/**
 * Whether a condition is for an account: it holds, or it depends only on caller facts that are
 * no permission (a count, a cart) the account's preset leaves open. A `when` naming a permission
 * the preset does not set is never guessed: not for it.
 */
function isFor(when: When | undefined, facts: AgentAccount['facts']): boolean {
  // a condition the set facts already rule out (admin and a count) is not for this account
  const holds = whenSettledFor(when, facts);
  if (holds !== null) return holds;
  // why: holds is null only with a `when` (whenSettledFor answers true without one)
  return [...whenFacts(when!)].every((fact) => Object.hasOwn(facts, fact) || !fact.startsWith('can:'));
}

/**
 * The public summary of what an agent connected to the app's MCP server can do (see the file
 * header for the rule): published by `GET ai/agents`, shown in the site's llms.txt.
 *
 * @param ai - The AI registry
 * @param texts - The request's texts (titles, descriptions, persona labels)
 * @param disabled - Capabilities the editor turned off (published settings)
 * @param resource - The MCP server's public URL (`mcp.resource`)
 * @returns The summary
 *
 * @example
 * ```typescript
 * agentsSummary(ai, texts, settings.disabled, 'https://shop.example/mcp');
 * // { resource: 'https://shop.example/mcp', accounts: [{ label: 'Pro', access: 'Ask for pro access in My account' }], capabilities: [{ title: 'Mes commandes', audiences: ['Pro'] }] }
 * ```
 */
export function agentsSummary<P>(
  ai: AIRegistry<P>,
  texts: Texts,
  disabled: readonly string[],
  resource: string
): AgentsSummary {
  const accounts = agentAccounts(ai.definition.personas, texts);
  const capabilities: AgentCapability[] = [];
  for (const cap of ai.capabilities) {
    const { browser, spec } = cap;
    if (browser || spec.chatOnly || spec.personOnly || disabled.includes(spec.name)) continue;
    // a capability over tables: for an account when one of its tables (on) is
    const units = capabilityUnits(cap).filter((unit) => !disabled.includes(unit.name));
    const audiences = accounts.filter(
      (account) => isFor(spec.when, account.facts) && units.some((unit) => isFor(unit.when, account.facts))
    );
    if (audiences.length === 0) continue;
    const description = texts.find(`capability.${spec.name}.description`) ?? spec.description;
    capabilities.push({
      title: texts.t(`capability.${spec.name}.title`),
      ...(description ? { description } : {}),
      audiences: audiences.flatMap((account) => (account.label === null ? [] : [account.label])),
    });
  }
  return {
    resource,
    accounts: accounts.flatMap((account) =>
      account.label === null ? [] : [{ label: account.label, ...(account.access === null ? {} : { access: account.access }) }]
    ),
    capabilities,
  };
}
