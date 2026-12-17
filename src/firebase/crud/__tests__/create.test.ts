// packages/functions/src/firebase/crud/__tests__/create.test.ts

/**
 * @fileoverview Unit tests for the Firestore create logic: status rule
 * (`DEFAULT_STATUS_VALUE`, `writeSchemaFor`) and parse-output writes.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('firebase-functions/v2', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn() },
}));

/** Last document added to the mock Firestore. */
let added: Record<string, unknown> = {};
const add = vi.fn(async (data: Record<string, unknown>) => {
  added = data;
  return { get: async () => ({ id: 'n1', data: () => added }) };
});
const mockDb = { collection: vi.fn(() => ({ add })) };

vi.mock('@donotdev/firebase/server', () => ({
  getFirebaseAdminFirestore: () => mockDb,
}));

// Import AFTER mocks are in place.
import { createSchemas, defineEntity } from '@donotdev/core/server';

import { createEntityLogicFactory } from '../create';
import { contactEntity } from '@dndev/test-entities';

const schemas = createSchemas(contactEntity);

const logic = createEntityLogicFactory('contacts', schemas.create as never, schemas.draft as never);
const context = { uid: 'u1', userRole: 'admin', caller: { uid: 'u1', role: 'admin', tier: 'free', memberships: [] }, request: { rawRequest: { get: () => undefined } } } as never;
const run = (payload: Record<string, unknown>) => logic({ payload }, context);

describe('createEntity status rule and writes', () => {
  beforeEach(() => {
    add.mockClear();
  });

  it('a create without status is published (DEFAULT_STATUS_VALUE) and validated as a create', async () => {
    await expect(run({ phone: '+33 6 12 34 56 78' })).rejects.toMatchObject({ code: 'invalid-argument' });
    await run({ name: 'Ana' });
    expect(added.status).toBe('available');
  });

  it('a draft is validated with the draft schema: required may be empty, filled values keep their format', async () => {
    await run({ status: 'draft', name: null });
    expect(added.status).toBe('draft');
    await expect(run({ status: 'draft', phone: 'TOTO' })).rejects.toMatchObject({ code: 'invalid-argument' });
  });

  it('writes the parse output: unknown, hidden and generated keys never reach the DB', async () => {
    await run({ name: 'Ana', secret: 's', role: 'admin', createdById: 'evil', id: 'x' });
    expect(added).not.toHaveProperty('secret');
    expect(added).not.toHaveProperty('role');
    expect(added).not.toHaveProperty('id');
    // createdById comes from the server metadata only
    expect(added.createdById).toBe('u1');
    expect(added.name).toBe('Ana');
  });
});

// CRUD rule 9: a required field is demanded only from a caller who supplies it. Firestore has
// no database `required` CHECK, so the row about to be stored is checked (`assertStoredRow`).
const text = (name: string) => ({ name, label: name, type: 'text', visibility: 'user' }) as const;
const required = { validation: { required: true } } as const;
/** `priority` is for admins; `reference` is filled by program code (locked). */
const ticketEntity = defineEntity({
  name: 'RuleNineTicket',
  collection: 'rule_nine_tickets',
  // Create tests: only admins update
  access: { create: 'user', read: 'user', update: 'admin', delete: 'admin' },
  fields: {
    subject: { ...text('subject'), ...required },
    priority: { ...text('priority'), ...required, editable: 'admin' },
    reference: { ...text('reference'), ...required, editable: false },
  },
});
const lockedEntity = defineEntity({
  name: 'RuleNineLocked',
  collection: 'rule_nine_locked',
  // Create tests: only admins update
  access: { create: 'user', read: 'user', update: 'admin', delete: 'admin' },
  fields: {
    subject: { ...text('subject'), ...required },
    reference: { ...text('reference'), ...required, editable: false },
  },
});
const factoryOf = (entity: typeof ticketEntity | typeof lockedEntity) => {
  const entitySchemas = createSchemas(entity);
  return createEntityLogicFactory(entity.collection, entitySchemas.create as never, entitySchemas.draft as never, entity);
};
const ctxOf = (role: string) =>
  ({ uid: 'u1', userRole: role, caller: { uid: 'u1', role, tier: 'free', memberships: [] }, request: { rawRequest: { get: () => undefined } } }) as never;
const issueKeys = (error: unknown): string[] =>
  ((error as { details?: { validationErrors?: { path?: { key: unknown }[] }[] } }).details?.validationErrors ?? []).map((issue) => String(issue.path?.[0]?.key));

describe('createEntity: required fields the caller does not supply (CRUD rule 9 + stored check)', () => {
  const tickets = factoryOf(ticketEntity);
  beforeEach(() => {
    add.mockClear();
  });

  it('a user omitting the admin-only required field on a published create passes validation, the stored check refuses it naming the field, nothing written', async () => {
    const error = await tickets({ payload: { subject: 'a' } }, ctxOf('user')).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'invalid-argument' });
    expect(issueKeys(error)).toEqual(['priority', 'reference']);
    expect(add).not.toHaveBeenCalled();
  });

  it('the same create as a draft is stored', async () => {
    await tickets({ payload: { status: 'draft', subject: 'a' } }, ctxOf('user'));
    expect(added.status).toBe('draft');
    expect(add).toHaveBeenCalledTimes(1);
  });

  it('an admin omitting the admin-only required field is refused by validation (invalid-argument), nothing written', async () => {
    await expect(tickets({ payload: { subject: 'a' } }, ctxOf('admin'))).rejects.toMatchObject({ code: 'invalid-argument' });
    expect(add).not.toHaveBeenCalled();
  });

  it('a user sending the admin-only field is refused by rule 5 (permission-denied, field named)', async () => {
    await expect(tickets({ payload: { subject: 'a', priority: 'high' } }, ctxOf('user'))).rejects.toMatchObject({
      code: 'permission-denied',
      details: { reason: 'field', field: 'priority' },
    });
    expect(add).not.toHaveBeenCalled();
  });

  it('a locked required field is demanded from nobody at validation: an admin omitting it passes it, the stored check names it', async () => {
    const locked = factoryOf(lockedEntity);
    const error = await locked({ payload: { subject: 'a' } }, ctxOf('admin')).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'invalid-argument' });
    expect(issueKeys(error)).toEqual(['reference']);
    expect(add).not.toHaveBeenCalled();
  });

  it('an admin sending the admin-only and the locked field is stored', async () => {
    await tickets({ payload: { subject: 'a', priority: 'high', reference: 'r1' } }, ctxOf('admin'));
    expect(added).toMatchObject({ subject: 'a', priority: 'high', reference: 'r1', status: 'available' });
  });
});
