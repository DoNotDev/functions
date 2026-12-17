// packages/functions/src/shared/ai/capabilities/__tests__/translate.test.ts
// Server texts: framework < app < editor overrides within a language; the visitor's language
// (then its base) before the fallback; `{{name}}` interpolation; a missing text throws.
// Fingerprint: canonical JSON ignores key order.

import { describe, expect, it } from 'vitest';

import { canonicalJson, inputFingerprint, sha256Hex } from '../../../idempotency/fingerprint';
import { createTexts, flattenMessages, textKeyBase } from '../translate';

const framework = (lang: string) =>
  ({
    en: flattenMessages({ capability: { bug: { title: 'Report a bug', done: 'Thanks {{name}}' } } }),
    fr: flattenMessages({ capability: { bug: { title: 'Signaler un bug' } } }),
  })[lang];

describe('createTexts', () => {
  it('framework text in the request language', async () => {
    expect((await createTexts('fr', 'en', { framework })).t('capability.bug.title')).toBe('Signaler un bug');
  });

  it('app messages beat the framework, overrides beat both', async () => {
    const app = { fr: { 'capability.bug.title': 'Un souci ?' } };
    expect((await createTexts('fr', 'en', { framework, app })).t('capability.bug.title')).toBe('Un souci ?');
    const overrides = { fr: { 'capability.bug.title': 'Un bug ?' } };
    expect((await createTexts('fr', 'en', { framework, app, overrides })).t('capability.bug.title')).toBe(
      'Un bug ?'
    );
  });

  it('the visitor language beats an override in the fallback language', async () => {
    const overrides = { en: { 'capability.bug.title': 'Bug!' } };
    expect((await createTexts('fr-CA', 'en', { framework, overrides })).t('capability.bug.title')).toBe(
      'Signaler un bug'
    );
  });

  it('falls back to the fallback language and interpolates', async () => {
    expect((await createTexts('fr', 'en', { framework })).t('capability.bug.done', { name: 'Ana' })).toBe(
      'Thanks Ana'
    );
  });

  it('a missing text throws; find returns undefined', async () => {
    const texts = await createTexts('fr', 'en', { framework });
    expect(() => texts.t('capability.nope.title')).toThrow(/missing in fr, en/);
    expect(texts.find('capability.nope.title')).toBeUndefined();
  });
});

describe('fingerprint', () => {
  it('canonical JSON sorts keys at every depth', async () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [{ y: 1, x: 2 }] } })).toBe(
      '{"a":{"c":[{"x":2,"y":1}],"d":2},"b":1}'
    );
  });

  it('equal inputs in another key order share a fingerprint', async () => {
    expect(await inputFingerprint({ a: 1, b: 2 })).toBe(await inputFingerprint({ b: 2, a: 1 }));
    expect(await inputFingerprint({ a: 1 })).not.toBe(await inputFingerprint({ a: 2 }));
    expect(await sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );
  });
});

describe('textKeyBase', () => {
  it('drops an i18next plural suffix (cardinal and ordinal), nothing else', () => {
    expect(textKeyBase('capability.orders.count_one')).toBe('capability.orders.count');
    expect(textKeyBase('capability.orders.count_few')).toBe('capability.orders.count');
    expect(textKeyBase('place_ordinal_other')).toBe('place');
    expect(textKeyBase('capability.conversation.output.turns.fields.resultType.options.input_required')).toBe(
      'capability.conversation.output.turns.fields.resultType.options.input_required'
    );
    expect(textKeyBase('capability.bug.title')).toBe('capability.bug.title');
  });
});
