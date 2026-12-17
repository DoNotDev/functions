// packages/functions/src/shared/ai/capabilities/__tests__/script.test.ts
// scriptOf: the one merge of the editor's script over the code's. A variant's buttons are
// replaced by its id (never by position), a variant the override does not name keeps the code's,
// an override naming no variant is never applied, the scope is replaced when set (null or absent:
// the code's), and the code's `when` and text keys always stay.

import { describe, expect, it } from 'vitest';

import { DEFAULT_BOT_SETTINGS } from '@donotdev/core/server';

import { scriptOf } from '../script';
import { shopAI } from './aiFixture';

describe('scriptOf', () => {
  it("no override: the code's welcome and scope", () => {
    const ai = shopAI();
    expect(scriptOf(ai, DEFAULT_BOT_SETTINGS)).toEqual({
      welcome: ai.definition.welcome,
      scope: ai.definition.scope,
    });
  });

  it("replaces a variant's buttons by its id, keeps its when and text, leaves the others", () => {
    const ai = shopAI();
    const { welcome } = scriptOf(ai, {
      ...DEFAULT_BOT_SETTINGS,
      welcome: { guest: [{ name: 'contact' }] },
    });
    expect(welcome).toEqual([
      ai.definition.welcome[0],
      { id: 'guest', text: 'welcome.guest', actions: [{ name: 'contact' }] },
    ]);
  });

  it('an empty list removes the buttons; an override naming no variant is never applied', () => {
    const ai = shopAI();
    const { welcome } = scriptOf(ai, {
      ...DEFAULT_BOT_SETTINGS,
      welcome: { member: [], removed: [{ name: 'faq' }] },
    });
    expect(welcome.map((w) => [w.id, w.actions])).toEqual([
      ['member', []],
      ['guest', [{ name: 'faq', title: 'welcome.askUs' }]],
    ]);
  });

  it('a prototype key is not an override', () => {
    const ai = shopAI({ welcome: [{ id: 'constructor', text: 'welcome.guest', actions: [{ name: 'faq' }] }] });
    expect(scriptOf(ai, { ...DEFAULT_BOT_SETTINGS, welcome: {} }).welcome[0]?.actions).toEqual([{ name: 'faq' }]);
  });

  it("the scope: replaced when set (an empty list included), the code's when null or absent", () => {
    const ai = shopAI();
    expect(scriptOf(ai, { ...DEFAULT_BOT_SETTINGS, scope: [{ name: 'contact' }] }).scope).toEqual([{ name: 'contact' }]);
    expect(scriptOf(ai, { ...DEFAULT_BOT_SETTINGS, scope: [] }).scope).toEqual([]);
    expect(scriptOf(ai, { ...DEFAULT_BOT_SETTINGS, scope: null }).scope).toEqual(ai.definition.scope);
    expect(scriptOf(shopAI({ scope: undefined }), DEFAULT_BOT_SETTINGS).scope).toEqual([]);
  });
});
