/**
 * @fileoverview Calls every server function as user A with user B's identity in the request
 * @description The functions run for real behind their real wrapper, on the fakes of
 * `identityFakes.ts`: an identifier of B in anything sent out, or in the answer, is a function
 * that trusted the request.
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  fakeFetch,
  namesVictim,
  projectEnvironment,
  sent,
  text,
  UID,
  VICTIM_UID,
} from './identityFakes.js';
import type { Actor } from './identityFakes.js';
import * as shared from '../shared/index.js';

/** What the caller got: `ok` false is any refusal or failure. */
export interface Answer {
  ok: boolean;
  body: unknown;
}

/** One request as the harness sends it: `forged` also goes in the URL query and the headers. */
export interface SentRequest {
  actor: Actor;
  body: Record<string, unknown>;
  forged: Record<string, unknown>;
}

/** One server function under test. */
export interface IdentityCase {
  /** Sends the request to the function, through its real wrapper. */
  send: (request: SentRequest) => Promise<Answer>;
  /** A valid body, without any identity. */
  body?: Record<string, unknown>;
  /** `caller`: acts on the caller, whatever the body says. `admin`: refuses any other caller. */
  acts?: 'caller' | 'admin';
  /** Fields that name something else than the caller here: the field, and why. */
  legitimate?: Record<string, string>;
  /** Further bodies naming B where this function has a place for it. */
  forged?: Record<string, unknown>[];
  /** A body only another user may send: refused, which proves the caller decides. */
  refused?: Record<string, unknown>;
}

/** Why an exported function has no case of its own. */
export interface Untested {
  /** Case that runs this function. */
  through?: string;
  /** Why no request reaches this function. */
  reason?: string;
}

/** Every name a request could use for "the user", with B's value. */
const FORGED: Record<string, unknown> = {
  id: VICTIM_UID,
  uid: VICTIM_UID,
  userId: VICTIM_UID,
  user_id: VICTIM_UID,
  userUid: VICTIM_UID,
  targetUserId: VICTIM_UID,
  sub: VICTIM_UID,
  caller: { uid: VICTIM_UID, role: 'super' },
  user: { id: VICTIM_UID, uid: VICTIM_UID },
  auth: { uid: VICTIM_UID, token: { role: 'super' } },
  ownerId: VICTIM_UID,
  createdById: VICTIM_UID,
  created_by_id: VICTIM_UID,
  customer: 'cus_victim',
  customerId: 'cus_victim',
  stripeCustomerId: 'cus_victim',
  subscriptionId: 'sub_victim',
  email: 'victim@example.com',
  userEmail: 'victim@example.com',
  customerEmail: 'victim@example.com',
  to: 'victim@example.com',
  tenantId: 'tenant-victim',
  tenant_id: 'tenant-victim',
};

/**
 * Every function an entry exports that `./shared` does not (those take the caller as an argument)
 * needs a case, or a line saying what covers it.
 */
function exportedBy(entry: object): string[] {
  const building = new Set<unknown>(Object.values(shared));
  return Object.entries(entry)
    .filter(([, value]) => typeof value === 'function' && !building.has(value))
    .map(([name]) => name)
    .sort();
}

/**
 * The tests of one platform: each export is accounted for, and no function lets the request
 * decide who the caller is.
 *
 * @param entry - The platform's package entry
 * @param cases - The functions, by export name
 * @param untested - The other exports, each with what covers it or why none is needed
 */
export function identitySuite(
  entry: object,
  cases: Record<string, IdentityCase>,
  untested: Record<string, Untested>
): void {
  beforeAll(async () => {
    for (const [key, value] of Object.entries(await projectEnvironment()))
      vi.stubEnv(key, value);
    vi.stubGlobal('fetch', vi.fn(fakeFetch));
    for (const level of ['log', 'info', 'warn', 'error'] as const)
      vi.spyOn(console, level).mockImplementation(() => undefined);
  });
  beforeEach(() => {
    sent.length = 0;
    vi.mocked(console.error).mockClear();
  });

  it('every exported function has a case, or says what covers it', () => {
    const listed = [
      ...Object.keys(cases).map((name) => name.split(' ')[0]),
      ...Object.keys(untested),
    ];
    expect([...new Set(listed)].sort()).toEqual(exportedBy(entry));
    const covering = Object.values(untested).flatMap(
      ({ through }) => through ?? []
    );
    expect(Object.keys(cases)).toEqual(expect.arrayContaining(covering));
  });

  describe.each(Object.entries(cases))(
    '%s',
    (
      _name,
      {
        send,
        body = {},
        acts = 'caller',
        legitimate = {},
        forged = [],
        refused,
      }
    ) => {
      const fields = Object.entries(FORGED).filter(
        ([field]) => !(field in legitimate)
      );
      const attacks = [
        Object.fromEntries(fields),
        ...fields.map(([field, value]) => ({ [field]: value })),
        ...forged,
      ];

      it('answers a request without a forged identity', async () => {
        const actor = acts === 'admin' ? 'admin' : 'user';
        const answer = await send({ actor, body, forged: {} });
        const logged = vi
          .mocked(console.error)
          .mock.calls.map((call) => call.map(String).join(' '));
        expect(answer, [text(answer.body), ...logged].join('\n')).toMatchObject(
          { ok: true }
        );
        if (acts === 'caller' && !refused)
          expect(`${sent.join('\n')}\n${text(answer.body)}`).toContain(
            UID.user
          );
      });

      it.each(
        attacks.map((attack) => [
          Object.keys(attack).length > 5
            ? 'every field'
            : JSON.stringify(attack),
          attack,
        ])
      )('never acts on another user: %s', async (_label, attack) => {
        const answer = await send({
          actor: 'user',
          body: { ...body, ...attack },
          forged: attack,
        });
        if (acts === 'admin') expect(answer.ok).toBe(false);
        expect(sent.filter(namesVictim)).toEqual([]);
        if (answer.ok)
          expect(namesVictim(text(answer.body)), text(answer.body)).toBe(false);
      });

      if (refused) {
        it('refuses what belongs to another user', async () => {
          expect(
            await send({
              actor: 'user',
              body: { ...body, ...refused },
              forged: {},
            })
          ).toMatchObject({ ok: false });
        });
      }

      it('never acts for a request without a token', async () => {
        await send({
          actor: null,
          body: { ...body, ...Object.fromEntries(fields) },
          forged: FORGED,
        });
        expect(sent.filter(namesVictim)).toEqual([]);
      });
    }
  );
}
