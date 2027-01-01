import { describe, expect, it } from 'vitest';

import { parseTokenResponse } from '../tokenResponse';

describe('parseTokenResponse', () => {
  it('reads a complete response', () => {
    const response = {
      access_token: 'a',
      token_type: 'Bearer',
      expires_in: 3600,
      refresh_token: 'r',
      scope: 'openid email',
      id_token: 'i',
      created_at: 1,
    };
    expect(parseTokenResponse(response)).toEqual(response);
  });

  it('accepts a response without expires_in, null fields included', () => {
    const token = parseTokenResponse({
      access_token: 'a',
      expires_in: null,
      refresh_token: null,
    });
    expect(token.expires_in).toBeUndefined();
    expect(token.refresh_token).toBeUndefined();
    expect(parseTokenResponse({ access_token: 'a' }).expires_in).toBeUndefined();
  });

  it('reads expires_in sent as digits as a number', () => {
    expect(
      parseTokenResponse({ access_token: 'a', expires_in: '3600' }).expires_in
    ).toBe(3600);
  });

  it('reads a list of scopes as the space-separated string', () => {
    expect(
      parseTokenResponse({ access_token: 'a', scope: ['x', 'y'] }).scope
    ).toBe('x y');
  });

  it.each(['soon', '', -1, {}, true])('refuses expires_in %j', (expires_in) => {
    expect(() => parseTokenResponse({ access_token: 'a', expires_in })).toThrow(
      'Provider returned invalid token format: expires_in'
    );
  });

  it.each([{}, { access_token: '' }, { access_token: 5 }])(
    'refuses %j: no access token',
    (response) => {
      expect(() => parseTokenResponse(response)).toThrow(
        'Provider returned invalid token format: access_token'
      );
    }
  );

  it.each([null, 'token', []])('refuses the body %j', (body) => {
    expect(() => parseTokenResponse(body)).toThrow(
      'Provider returned invalid token format'
    );
  });

  it("names the provider's error code of a 200 answer", () => {
    expect(() =>
      parseTokenResponse({ error: 'bad_verification_code' })
    ).toThrow('bad_verification_code');
  });

  it('never quotes a received value', () => {
    expect(() =>
      parseTokenResponse({ access_token: 'secret', refresh_token: 987654 })
    ).toThrow(/^(?!.*(secret|987654))/);
  });
});
