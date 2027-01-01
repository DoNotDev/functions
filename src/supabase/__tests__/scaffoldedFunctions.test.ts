/**
 * @fileoverview The Supabase functions `dndev init` writes start
 * @description A template that calls its factory without an argument must be allowed to:
 * `set-custom-claims` did it without the required allowlist and crashed in every new project.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import * as supabase from '../index.js';

const TEMPLATES = fileURLToPath(
  new URL(
    '../../../../cli/templates/functions-supabase/supabase/functions/',
    import.meta.url
  )
);

const factories = new Map<string, unknown>(Object.entries(supabase));

const served = readdirSync(TEMPLATES, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map(({ name }) => {
    const source = readFileSync(`${TEMPLATES}${name}/index.ts.example`, 'utf8');
    const call = /Deno\.serve\((\w+)(?:\((.*)\))?\);/.exec(source);
    return { name, factory: call?.[1] ?? '', args: call?.[2] };
  });

describe('scaffolded Supabase functions', () => {
  it.each(served.filter(({ args }) => args === ''))(
    '$name starts with no argument',
    ({ factory }) => {
      const create = factories.get(factory);
      if (typeof create !== 'function') throw new Error(`No ${factory}`);
      expect(create()).toBeTypeOf('function');
    }
  );

  it('set-custom-claims starts with the empty allowlist it is given', () => {
    const template = served.find(({ name }) => name === 'set-custom-claims');
    expect(template?.args).toBe('{ allowedClaimKeys: [] }');
    expect(supabase.createSetCustomClaims({ allowedClaimKeys: [] })).toBeTypeOf(
      'function'
    );
  });
});
