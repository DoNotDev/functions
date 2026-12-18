// packages/functions/src/shared/ai/capabilities/__tests__/agents.test.ts
// GET ai/agents (decision 2026-12-14-agent-access, D1): the public summary of the MCP server the
// site's llms.txt shows. Only what a signed-in, non-admin account may have an agent do: never an
// admin-only capability, one not offered on mcp (a browser button) or one the editor turned off.

import * as v from 'valibot';
import { beforeEach, describe, expect, it } from 'vitest';

import { defineCapability } from '../define';
import { aiOperation, describeAI } from '../dispatch';
import type { AIOperation } from '../dispatch';
import type { MemoryAIStores } from '../stores';
import {
  contact,
  faq,
  freshStores,
  frameworkTexts,
  openCart,
  orders,
  parcelLabel,
  problem,
  secret,
  shopAI,
} from './aiFixture';

const RESOURCE = 'https://shop.example/mcp';

const approve = defineCapability({
  name: 'approve',
  inputSchema: v.object({}),
  outputSchema: v.object({}),
  annotations: { readOnlyHint: false, destructiveHint: false },
  offeredOn: ['chat', 'button', 'api'],
  handler: async () => ({ resultType: 'complete', structuredContent: {} }),
});

const PERSONAS = [
  { id: 'guest', label: 'persona.guest', facts: { 'can:signed-in': false, 'can:admin': false, 'can:orders:view': false } },
  { id: 'member', label: 'persona.member', facts: { 'can:signed-in': true, 'can:admin': false, 'can:orders:view': false } },
  {
    id: 'buyer',
    label: 'persona.buyer',
    facts: { 'can:signed-in': true, 'can:admin': false, 'can:orders:view': true },
    access: 'persona.buyer.access',
  },
  { id: 'admin', label: 'persona.admin', access: 'persona.admin.access', facts: { 'can:signed-in': true, 'can:admin': true, 'can:orders:view': true } },
];

const MESSAGES = {
  en: {
    'persona.guest': 'Guest',
    'persona.member': 'Member',
    'persona.buyer': 'Buyer',
    'persona.admin': 'Admin',
    'persona.buyer.access': 'Ask for buyer access in My account',
    'persona.admin.access': 'Secret admin way in',
    'capability.approve.title': 'approve title',
  },
};

let stores: MemoryAIStores;

type Summary = { resource: string; accounts: { label: string; access?: string }[]; capabilities: { title: string; description?: string; audiences: string[] }[] };

const agents = async (ai = shopAI(), mcpResource: string | null = RESOURCE) =>
  describeAI(ai, aiOperation(ai, 'GET', 'agents?language=en') as Extract<AIOperation, { kind: 'get' }>, {
    stores,
    frameworkTexts,
    serverUrl: 'https://x.supabase.co/functions/v1',
    basePath: 'ai',
    mcpResource,
  });

describe('GET ai/agents', () => {
  beforeEach(() => {
    stores = freshStores({ disabled: ['contact'], approval: {}, texts: {} });
  });

  it('404 without an MCP server', async () => {
    expect(await agents(shopAI(), null)).toMatchObject({ status: 404 });
  });

  it('without personas: what any signed-in account may use, never a guessed permission or an admin one', async () => {
    const answer = await agents();
    expect(answer.status).toBe(200);
    const body = answer.body as Summary;
    expect(body.resource).toBe(RESOURCE);
    expect(body.accounts).toEqual([]);
    // problem needs can:orders:view, no preset fixes: left out; secret is admin-only; openCart a
    // browser button; contact turned off by the editor
    expect(body.capabilities).toEqual([
      { title: 'faq title', description: 'A general question about the service', audiences: [] },
      { title: 'orders title', audiences: [] },
    ]);
  });

  it('with personas: the signed-in, non-admin ones each capability is for, labels rendered', async () => {
    const ai = shopAI({
      capabilities: [faq, problem, orders, secret, contact, openCart, parcelLabel, approve],
      personas: PERSONAS,
      messages: MESSAGES,
    });
    const body = (await agents(ai)).body as Summary;
    expect(body.capabilities.map(({ title, audiences }) => ({ title, audiences }))).toEqual([
      { title: 'faq title', audiences: ['Member', 'Buyer'] },
      { title: 'problem title', audiences: ['Buyer'] },
      { title: 'orders title', audiences: ['Member', 'Buyer'] },
      // the write kept out of the chat is an MCP tool: listed for whom it holds
      { title: 'parcelLabel title', audiences: ['Buyer'] },
    ]);
    // each account an agent may act for, with how a person gets it (none for Member)
    expect(body.accounts).toEqual([
      { label: 'Member' },
      { label: 'Buyer', access: 'Ask for buyer access in My account' },
    ]);
    const published = JSON.stringify(body);
    // the admin-only capability and the admin persona never reach the public summary
    expect(published).not.toContain('secret');
    expect(published).not.toContain('Admin');
    expect(published).not.toContain('Secret admin way in');
    // nor the one not offered on mcp: an agent cannot call it
    expect(published).not.toContain('approve');
  });

  it('a bad language is 400', async () => {
    const ai = shopAI();
    const answer = await describeAI(
      ai,
      aiOperation(ai, 'GET', 'agents?language=../x') as Extract<AIOperation, { kind: 'get' }>,
      { stores, frameworkTexts, serverUrl: 'https://x.supabase.co/functions/v1', basePath: 'ai', mcpResource: RESOURCE }
    );
    expect(answer.status).toBe(400);
  });
});
