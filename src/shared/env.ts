/**
 * @fileoverview Environment variables of a function, on any runtime
 * @description Supabase Edge Functions run on Deno, Firebase and Vercel on Node.
 * This package compiles against the Node lib types, which have no `Deno`
 * global. Internal: not re-exported from any package entry.
 *
 * @version 0.2.0
 * @since 0.2.2
 * @author AMBROISE PARK Consulting
 */

/** The part of the Deno namespace read by this package. */
interface DenoEnvNamespace {
  env?: { get(key: string): string | undefined };
}

/**
 * An environment variable (Deno, else Node).
 *
 * @param key - Variable name
 * @returns Its value, undefined when unset
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export function readEnv(key: string): string | undefined {
  // why: the Deno global is absent from the Node lib types this package compiles against
  const deno = (globalThis as { Deno?: DenoEnvNamespace }).Deno;
  return deno ? deno.env?.get(key) : process.env[key];
}

/**
 * An environment variable the function cannot run without.
 *
 * @param key - Variable name
 * @returns Its value
 * @throws {Error} The variable is unset or empty
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export function requireEnv(key: string): string {
  const value = readEnv(key);
  if (!value) throw new Error(`Missing ${key} environment variable`);
  return value;
}
