// packages/functions/src/firebase/crud/__tests__/update.test.ts

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('firebase-functions/v2', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn() },
}));

/** Stored document of the mock Firestore (one collection, one document). */
let stored: Record<string, unknown> = {};
const update = vi.fn(async (data: Record<string, unknown>) => {
  stored = { ...stored, ...data };
});
const docRef = {
  get: vi.fn(async () => ({ exists: true, id: 'c1', data: () => stored })),
  update,
};
const mockDb = { collection: vi.fn(() => ({ doc: () => docRef })) };

vi.mock('@donotdev/firebase/server', () => ({
  getFirebaseAdminFirestore: () => mockDb,
}));

// Import AFTER mocks are in place.
import { createSchemas, defineEntity } from '@donotdev/core/server';

import { updateEntityLogicFactory } from '../update';
import { contactEntity } from '@dndev/test-entities';

const schemas = createSchemas(contactEntity);

const logic = updateEntityLogicFactory('contacts', schemas.update as never, schemas.draft as never);
const context = { uid: 'u1', userRole: 'admin', caller: { uid: 'u1', role: 'admin', tier: 'free', memberships: [] }, request: { rawRequest: { get: () => undefined } } } as never;
const run = (payload: Record<string, unknown>) => logic({ id: 'c1', payload }, context);

describe('updateEntity validation (same rules as the client)', () => {
  beforeEach(() => {
    update.mockClear();
  });

  it('non-draft: checks what the update writes against the update schema', async () => {
    // Legacy document with a required field empty: the update schema does not demand it, but the
    // row about to be stored must hold it (no database CHECK on Firestore): refused, nothing written
    stored = { name: null, status: 'available' };
    await expect(run({ phone: '+33 6 12 34 56 78' })).rejects.toMatchObject({ code: 'invalid-argument' });
    expect(update).not.toHaveBeenCalled();
    await expect(run({ name: null })).rejects.toMatchObject({ code: 'invalid-argument' });
    await expect(run({ name: '' })).rejects.toMatchObject({ code: 'invalid-argument' });
    await expect(run({ phone: 'TOTO' })).rejects.toMatchObject({ code: 'invalid-argument' });
  });

  it('draft: required fields may be empty, filled ones keep their format', async () => {
    stored = { name: 'Ana', status: 'draft' };
    await expect(run({ name: null })).resolves.toBeDefined();
    await expect(run({ phone: 'TOTO' })).rejects.toMatchObject({ code: 'invalid-argument' });
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('writes the parse output of the sent keys, never the raw payload', async () => {
    stored = { name: 'Ana', status: 'available' };
    await run({ phone: '+33 6 12 34 56 78', createdById: 'evil', role: 'admin' });
    const written = update.mock.calls[0]![0];
    expect(written).toMatchObject({ phone: '+33 6 12 34 56 78' });
    expect(written).not.toHaveProperty('role');
    expect(written.createdById).toBeUndefined();
    expect(written).not.toHaveProperty('name');
  });

  it('status rule: the sent status wins over the stored one (writeSchemaFor)', async () => {
    // Publishing a draft: the patch is checked against the update schema
    stored = { name: null, status: 'draft' };
    await expect(run({ status: 'available', name: '' })).rejects.toMatchObject({ code: 'invalid-argument' });
    // Back to draft from a published document: the merged document against the draft schema
    stored = { name: 'Ana', status: 'available' };
    await expect(run({ status: 'draft', name: null })).resolves.toBeDefined();
  });

  it('publishing a draft through a status-only patch checks the whole merged document', async () => {
    update.mockClear();
    // Stored null required field
    stored = { name: null, status: 'draft' };
    await expect(run({ status: 'available' })).rejects.toMatchObject({ code: 'invalid-argument' });
    // Required key absent from the stored document (counted as null)
    stored = { status: 'draft' };
    await expect(run({ status: 'available' })).rejects.toMatchObject({ code: 'invalid-argument' });
    expect(update).not.toHaveBeenCalled();
    // Filled in: published; only the sent keys are written
    stored = { name: 'Ana', status: 'draft' };
    await expect(run({ status: 'available' })).resolves.toBeDefined();
    const written = update.mock.calls[0]![0];
    expect(written.status).toBe('available');
    expect(written).not.toHaveProperty('name');
  });

  it('soft-deleting a draft stays relaxed (deleted is hidden)', async () => {
    stored = { name: null, status: 'draft' };
    await expect(run({ status: 'deleted' })).resolves.toBeDefined();
  });
});

/** Updated by users on their own rows; `cost` is for admins, `pin` is never shown. */
const vaultEntity = defineEntity({
  name: 'UpdVault',
  collection: 'upd_vaults',
  access: { read: 'user', update: 'user' },
  ownership: { ownerFields: ['createdById'] },
  fields: {
    label: { name: 'label', label: 'label', type: 'text', visibility: 'user' },
    cost: { name: 'cost', label: 'cost', type: 'number', visibility: 'admin' },
    pin: { name: 'pin', label: 'pin', type: 'number', visibility: 'hidden' },
    createdById: { name: 'createdById', label: 'createdById', type: 'text', visibility: 'user' },
  },
});
const vaultSchemas = createSchemas(vaultEntity);
const vaultLogic = updateEntityLogicFactory(
  vaultEntity.collection,
  vaultSchemas.update as never,
  vaultSchemas.draft as never,
  vaultEntity
);
const asRole = (userRole: string, uid: string) =>
  ({ uid, userRole, caller: { uid, role: userRole, tier: 'free', memberships: [] }, request: { rawRequest: { get: () => undefined } } }) as never;

describe('updateEntity result: what the caller sees', () => {
  beforeEach(() => {
    stored = { label: 'a', cost: 7, pin: 1234, createdById: 'u2', status: 'available' };
  });

  it('an owner below admin gets no admin or hidden field back', async () => {
    const result = await vaultLogic({ id: 'c1', payload: { label: 'b' } }, asRole('user', 'u2'));
    expect(result).toMatchObject({ id: 'c1', label: 'b' });
    expect(result).not.toHaveProperty('cost');
    expect(result).not.toHaveProperty('pin');
    // the stored document keeps them
    expect(stored).toMatchObject({ cost: 7, pin: 1234 });
  });

  it('an admin gets the admin field, never the hidden one', async () => {
    const result = await vaultLogic({ id: 'c1', payload: { label: 'b' } }, asRole('admin', 'a1'));
    expect(result).toMatchObject({ id: 'c1', label: 'b', cost: 7 });
    expect(result).not.toHaveProperty('pin');
  });
});

// CRUD rule 9: a required field is demanded only from a caller who supplies it. Firestore has
// no database `required` CHECK, so the updated row (stored row + written values) is checked
// (`assertStoredRow`).
const textField = (name: string) => ({ name, label: name, type: 'text', visibility: 'user' }) as const;
const requiredField = { validation: { required: true } } as const;
/** `priority` is for admins. */
const ticketEntity = defineEntity({
  name: 'RuleNineUpdTicket',
  collection: 'rule_nine_upd_tickets',
  access: { create: 'user', read: 'user', update: 'user', delete: 'admin' },
  // Users update the rows they created
  ownership: { ownerFields: ['createdById'] },
  fields: {
    subject: { ...textField('subject'), ...requiredField },
    priority: { ...textField('priority'), ...requiredField, editable: 'admin' },
  },
});
const ticketSchemas = createSchemas(ticketEntity);
const ticketLogic = updateEntityLogicFactory(
  ticketEntity.collection,
  ticketSchemas.update as never,
  ticketSchemas.draft as never,
  ticketEntity
);
const ticketIssueKeys = (error: unknown): string[] =>
  ((error as { details?: { validationErrors?: { path?: { key: unknown }[] }[] } }).details?.validationErrors ?? []).map((issue) => String(issue.path?.[0]?.key));

describe('updateEntity: required fields the caller does not supply (CRUD rule 9 + stored check)', () => {
  beforeEach(() => {
    update.mockClear();
  });

  it("a user's update of a published row keeping the admin-only field passes", async () => {
    stored = { createdById: 'u1', subject: 'a', priority: 'high', status: 'available' };
    await expect(ticketLogic({ id: 'c1', payload: { subject: 'b' } }, asRole('user', 'u1'))).resolves.toBeDefined();
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('a user clearing the admin-only field is refused by the write check (rule 5: a change of a field it may not write), nothing written', async () => {
    stored = { createdById: 'u1', subject: 'a', priority: 'high', status: 'available' };
    await expect(ticketLogic({ id: 'c1', payload: { priority: null } }, asRole('user', 'u1'))).rejects.toMatchObject({
      code: 'permission-denied',
      details: { field: 'priority' },
    });
    expect(update).not.toHaveBeenCalled();
  });

  it('an admin clearing it is refused by validation (invalid-argument): the admin supplies the field, so it is demanded', async () => {
    stored = { createdById: 'u1', subject: 'a', priority: 'high', status: 'available' };
    await expect(ticketLogic({ id: 'c1', payload: { priority: null } }, asRole('admin', 'a1'))).rejects.toMatchObject({ code: 'invalid-argument' });
    expect(update).not.toHaveBeenCalled();
  });

  it('a user publishing a draft that lacks the admin-only field is refused by the stored check, nothing written', async () => {
    stored = { createdById: 'u1', subject: 'a', status: 'draft' };
    const error = await ticketLogic({ id: 'c1', payload: { status: 'available' } }, asRole('user', 'u1')).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'invalid-argument' });
    expect(ticketIssueKeys(error)).toEqual(['priority']);
    expect(update).not.toHaveBeenCalled();
  });

  it('an admin filling the field when publishing the draft is stored', async () => {
    stored = { createdById: 'u1', subject: 'a', status: 'draft' };
    await ticketLogic({ id: 'c1', payload: { status: 'available', priority: 'high' } }, asRole('admin', 'a1'));
    expect(update.mock.calls[0]![0]).toMatchObject({ status: 'available', priority: 'high' });
  });

  it('a draft stays storable without the field', async () => {
    stored = { createdById: 'u1', subject: 'a', status: 'draft' };
    await expect(ticketLogic({ id: 'c1', payload: { subject: 'b' } }, asRole('user', 'u1'))).resolves.toBeDefined();
  });
});
