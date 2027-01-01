/**
 * @fileoverview OAuth token response parsing
 * @description The one reading of a provider's token endpoint response, on every platform
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import type { TokenResponse } from '@donotdev/core/server';

/** Seconds: a number, or the digits of one (some providers send a string). */
const secondsSchema = v.union([
  v.pipe(v.number(), v.minValue(0)),
  v.pipe(v.string(), v.regex(/^\d+$/), v.transform(Number)),
]);

/** Scopes: a string, or a list (Twitch), read as the space-separated string of RFC 6749. */
const scopeSchema = v.union([
  v.string(),
  v.pipe(
    v.array(v.string()),
    v.transform((scopes) => scopes.join(' '))
  ),
]);

const tokenResponseSchema = v.object({
  access_token: v.pipe(v.string(), v.nonEmpty()),
  token_type: v.nullish(v.string()),
  expires_in: v.nullish(secondsSchema),
  refresh_token: v.nullish(v.string()),
  scope: v.nullish(scopeSchema),
  id_token: v.nullish(v.string()),
  created_at: v.nullish(secondsSchema),
});

/** The error code of a token endpoint that answers 200 with an error (GitHub, Slack). */
const errorResponseSchema = v.object({
  error: v.pipe(v.string(), v.regex(/^[\w.-]{1,64}$/)),
});

/**
 * Parse a provider's token endpoint response.
 *
 * `access_token` is required. The other fields may be left out or null; one of the wrong
 * type is refused. The error names the provider's error code or the invalid fields, never
 * their values.
 *
 * @param data - The response's JSON body
 * @returns The token response
 * @throws Error when the response is not a token response
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */
export function parseTokenResponse(data: unknown): TokenResponse {
  const parsed = v.safeParse(tokenResponseSchema, data);
  if (!parsed.success) {
    const refused = v.safeParse(errorResponseSchema, data);
    const reason = refused.success
      ? refused.output.error
      : parsed.issues.map((issue) => v.getDotPath(issue) ?? 'body').join(', ');
    throw new Error(`Provider returned invalid token format: ${reason}`);
  }

  const token = parsed.output;
  return {
    access_token: token.access_token,
    token_type: token.token_type ?? undefined,
    expires_in: token.expires_in ?? undefined,
    refresh_token: token.refresh_token ?? undefined,
    scope: token.scope ?? undefined,
    id_token: token.id_token ?? undefined,
    created_at: token.created_at ?? undefined,
  };
}
