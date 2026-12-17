/**
 * @fileoverview The service-privileges allowlist (S1): only the system modules named in
 * `SERVICE_CLIENT_MODULES` create the service-role client. Fails when any other module of the
 * package imports a service client factory (`supabase/serviceClient.ts`, the Vercel twin
 * `vercel/supabaseAdmin.ts`) or reads the project's secret key itself, and when an allowlisted
 * module no longer needs it (the list stays exact).
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { SERVICE_CLIENT_MODULES } from '../serviceClient.js';

const SRC = fileURLToPath(new URL('../../', import.meta.url));

/** The package's source modules (tests and declaration files aside), paths from `src`. */
function sourceModules(): string[] {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .map((path) => path.split('\\').join('/'))
    .filter((path) => /\.ts$/.test(path) && !path.endsWith('.d.ts') && !path.includes('__tests__/'));
}

const FACTORIES = new Set(['supabase/serviceClient.ts', 'vercel/supabaseAdmin.ts']);
const IMPORTS_FACTORY = /from\s+['"][^'"]*\/(serviceClient|supabaseAdmin)\.js['"]/;
const READS_SECRET = /SUPABASE_SECRET_KEY|SUPABASE_SERVICE_ROLE_KEY/;

/** Code of a module without its comments (a doc may name a key). */
function codeOf(path: string): string {
  return readFileSync(join(SRC, path), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

describe('service privileges allowlist', () => {
  const modules = sourceModules();
  const allowed = new Set(Object.keys(SERVICE_CLIENT_MODULES));

  it('only allowlisted modules import a service client factory', () => {
    const importers = modules.filter((path) => !FACTORIES.has(path) && IMPORTS_FACTORY.test(codeOf(path)));
    expect(importers.filter((path) => !allowed.has(path))).toEqual([]);
  });

  it('every allowlisted module exists and still uses it (the list stays exact)', () => {
    for (const path of allowed) {
      expect(modules, path).toContain(path);
      if (!FACTORIES.has(path)) expect(IMPORTS_FACTORY.test(codeOf(path)), path).toBe(true);
    }
  });

  it('no other module reads the secret key', () => {
    const readers = modules.filter((path) => READS_SECRET.test(codeOf(path)));
    expect(readers.filter((path) => !FACTORIES.has(path))).toEqual([]);
  });

  it('allowlisted modules say why', () => {
    for (const [path, why] of Object.entries(SERVICE_CLIENT_MODULES)) expect(why.length, path).toBeGreaterThan(0);
  });

  it('the source scan sees this package', () => {
    expect(relative(SRC, join(SRC, 'supabase/serviceClient.ts'))).toBe('supabase/serviceClient.ts');
    expect(modules).toContain('supabase/caller.ts');
  });
});
