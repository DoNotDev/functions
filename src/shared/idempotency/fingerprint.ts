// packages/functions/src/shared/idempotency/fingerprint.ts

/**
 * @fileoverview Server hashes: SHA-256 and the idempotency fingerprint of an input
 * @description An idempotency key is stored with a fingerprint of the input it was first used
 * with; the same key with a different input is refused (422, Stripe semantics). The fingerprint
 * is the SHA-256 of a canonical JSON (keys sorted), so two equal inputs written with keys in
 * another order are the same call. Runtime-agnostic (Web Crypto).
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

/**
 * SHA-256 of `text`, hex.
 *
 * @param text - UTF-8 text
 * @returns 64 hex characters
 */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text)
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
}

/**
 * JSON with object keys sorted at every depth: equal values give equal text whatever the key
 * order they were built with. `undefined` properties are dropped, as `JSON.stringify` does.
 *
 * @param value - A JSON-compatible value
 * @returns Canonical JSON text
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    typeof inner === 'object' && inner !== null && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        )
      : inner
  );
}

/**
 * The idempotency fingerprint of a request input: SHA-256 of its canonical JSON. Only the
 * validated input counts (for a capability: history and language are context, not the request).
 *
 * @param input - The validated input
 * @returns Hex fingerprint
 */
export function inputFingerprint(input: unknown): Promise<string> {
  return sha256Hex(canonicalJson(input));
}
