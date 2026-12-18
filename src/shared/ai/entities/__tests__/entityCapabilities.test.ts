// packages/functions/src/shared/ai/entities/__tests__/entityCapabilities.test.ts
// entityCapabilities: at most four verbs (browse, search, get, update), the table a picklist,
// each table gated on its own (`tables`: when, chat, approval); each call validated against its
// table (hidden fields never filtered, sorted nor written, updates within the editable fields);
// search reads the rows the table offers (none: no Jev call), above the cap picks those to score
// by the criteria Jev reads and their words, scores with Jev, groups by a reference, drops the rows whose `exclude` field holds what the
// visitor names to avoid; a table's 1:1 extensions (`extend`) read once per
// extension per call, set as `row[key]` (null when none or refused), read by the scoring and
// described in the output schema; handlers only call the port, CRUD errors become issues
// (a refused role a bare 403); texts per verb and table over the framework sentence; a table's own
// reply line (found / empty) over its verb's; definition
// problems in one error.

import * as v from 'valibot';
import { describe, expect, it, vi } from 'vitest';

import { AI_LIMITS, defineEntity, DoNotDevError } from '@donotdev/core/server';
import type { JevAnswer, JevRequest } from '@donotdev/core/server';

import { tableUnitName } from '../../capabilities/define';
import type { CapabilityContext } from '../../capabilities/define';
import { createTexts } from '../../capabilities/translate';
import { entityCapabilities } from '../capabilities';
import type { EntityCapabilitiesOptions } from '../capabilities';
import type { EntityPort, EntityRow } from '../port';
import { criteriaFilters, criteriaMet, criterionId, excludeId, fitId, rowsToScore, SEARCH_GATE_ID } from '../rank';

const brandEntity = defineEntity({
  name: 'Brand',
  collection: 'brands',
  access: { read: 'guest' },
  fields: {
    name: { name: 'name', label: 'fields.name', type: 'text', visibility: 'guest' },
    slug: { name: 'slug', label: 'fields.slug', type: 'text', visibility: 'guest' },
  },
});

const productEntity = defineEntity({
  name: 'Product',
  collection: 'products',
  access: { read: 'admin', update: 'admin' },
  listFields: ['name', 'price', 'category', 'skin', 'brandId'],
  listCardFields: { title: ['name'], content: ['summary', 'points'] },
  fields: {
    name: { name: 'name', label: 'fields.name', type: 'text', visibility: 'admin', validation: { required: true } },
    price: { name: 'price', label: 'fields.price', type: 'number', visibility: 'admin', validation: { required: true } },
    category: {
      name: 'category',
      label: 'fields.category',
      type: 'select',
      visibility: 'admin',
      validation: { required: true, options: [{ value: 'face', label: 'options.category.face' }, { value: 'body', label: 'options.category.body' }] },
    },
    skin: {
      name: 'skin',
      label: 'fields.skin',
      type: 'multiselect',
      visibility: 'admin',
      validation: {
        options: [
          { value: 'dry', label: 'options.skin.dry' },
          { value: 'oily', label: 'options.skin.oily' },
          { value: 'all', label: 'options.skin.all' },
        ],
      },
      filter: { wildcard: 'all' },
    },
    brandId: { name: 'brandId', label: 'fields.brand', type: 'reference', visibility: 'admin', validation: { reference: 'brands' } },
    summary: { name: 'summary', label: 'fields.summary', type: 'textarea', visibility: 'admin' },
    points: {
      name: 'points',
      label: 'fields.points',
      type: 'field-array',
      visibility: 'admin',
      options: { fieldSpecific: { fields: [{ name: 'text', type: 'text', label: 'fields.point' }] } },
    },
    rrp: { name: 'rrp', label: 'fields.rrp', type: 'currency', visibility: 'admin', editable: false },
    margin: { name: 'margin', label: 'fields.margin', type: 'currency', visibility: 'hidden' },
    cost: { name: 'cost', label: 'fields.cost', type: 'number', visibility: 'hidden' },
    sku: { name: 'sku', label: 'fields.sku', type: 'text', visibility: 'admin', editable: false },
    inci: { name: 'inci', label: 'fields.inci', type: 'text', visibility: 'admin', editable: false },
  },
});

const orderEntity = defineEntity({
  name: 'Order',
  collection: 'orders',
  access: { read: 'admin' },
  fields: {
    total: { name: 'total', label: 'fields.total', type: 'number', visibility: 'admin' },
  },
});

/** The products' 1:1 extension (one default offer per product). */
const offerEntity = defineEntity({
  name: 'ProductOffer',
  collection: 'product_offers',
  access: { read: 'admin' },
  fields: {
    productId: { name: 'productId', label: 'fields.product', type: 'reference', visibility: 'admin', validation: { reference: 'products' } },
    isDefault: { name: 'isDefault', label: 'fields.isDefault', type: 'boolean', visibility: 'admin' },
    priceExclVat: { name: 'priceExclVat', label: 'fields.priceExclVat', type: 'number', visibility: 'admin' },
  },
});
const OFFER = { offer: { entity: offerEntity, field: 'productId', where: { isDefault: true } } };

const entities = { brandEntity, productEntity, orderEntity, notAnEntity: 42 };

const locales = {
  en: {
    'entity-brand': { name: 'Brand', namePlural: 'Brands', fields: { name: 'Name', slug: 'Slug' } },
    'entity-product': {
      name: 'Product',
      namePlural: 'Products',
      fields: { name: 'Name', price: 'Price', category: 'Category', skin: 'Skin', brand: 'Brand', summary: 'Summary', points: 'Points', rrp: 'RRP incl. VAT', margin: 'Margin', cost: 'Cost', sku: 'SKU', inci: 'INCI' },
      options: { category: { face: 'Face', body: 'Body' }, skin: { dry: 'Dry', oily: 'Oily', all: 'All skins' } },
    },
    'entity-order': { name: 'Order', namePlural: 'Orders', fields: { total: 'Total' } },
  },
};

const admin = { fact: 'can:admin', op: 'truthy' } as const;

function fakePort() {
  return {
    search: vi.fn<EntityPort<null>['search']>(async () => []),
    get: vi.fn<EntityPort<null>['get']>(async () => ({ id: 'p1', name: 'Cream' })),
    update: vi.fn<EntityPort<null>['update']>(async (_entity, input) => ({ id: input.id, ...input.values })),
  };
}

const PRODUCTS = { verbs: ['browse', 'search', 'get'] as const, when: admin };

function build(over: Partial<EntityCapabilitiesOptions<null>> = {}, port = fakePort()) {
  const out = entityCapabilities(entities, { port, tables: { products: PRODUCTS }, locales, ...over });
  const cap = (name: string) => {
    const found = out.capabilities.find((c) => c.name === name);
    if (!found) throw new Error(`no ${name}`);
    return found;
  };
  return { ...out, cap, port };
}

/** Jev's answers, in the order of the calls. */
function fakeJev(...answers: Record<string, JevAnswer>[]) {
  const requests: JevRequest[] = [];
  const call = vi.fn(async (request: JevRequest) => {
    requests.push(request);
    const next = answers.shift();
    if (!next) throw new Error('no Jev answer left');
    return { response: { model: 'jev-test', answers: next, usage: { input_tokens: 1, output_tokens: 1 } } };
  });
  return { requests, call };
}

const noul = (value: number): JevAnswer => ({ type: 'noul', noul: value });
const score = (value: number): JevAnswer => ({ type: 'score', score: value, confidence: 0.9, legend: {}, probabilities: {} });

/**
 * A capability context with the parts the entity handlers read; t echoes the key, find holds only
 * the optional texts given (`texts`: the app's per-table lines).
 */
function contextOf(jev = fakeJev(), texts: Readonly<Record<string, string>> = {}): CapabilityContext<null> {
  return {
    caller: { sub: 'u1', facts: {} },
    platform: null,
    t: (key: string) => key,
    find: (key: string) => texts[key],
    history: [],
    jev: { model: 'jev-test', apiKey: () => 'key', call: jev.call },
  } as unknown as CapabilityContext<null>;
}
const ctx = contextOf();

type Cap = ReturnType<ReturnType<typeof build>['cap']>;
const run = (capability: Cap, input: unknown, context = ctx) =>
  capability.spec.handler!(v.parse(capability.spec.inputSchema, input) as never, context);

describe('entityCapabilities: four verbs over the opted-in tables', () => {
  it('builds only the verbs some table opts in, in a fixed order, the table a picklist', () => {
    const { capabilities, cap } = build({ tables: { products: PRODUCTS, orders: { verbs: ['browse'], when: admin } } });
    expect(capabilities.map((c) => c.name)).toEqual(['browse', 'search', 'get']);
    expect(v.safeParse(cap('browse').spec.inputSchema, { table: 'orders' }).success).toBe(true);
    expect(v.safeParse(cap('get').spec.inputSchema, { table: 'orders', id: 'o1' }).success).toBe(false);
    expect(v.safeParse(cap('browse').spec.inputSchema, { table: 'brands' }).success).toBe(false);
  });

  it('gates each table on its own: its when, chat, and the update approval; get and update are API only', () => {
    const approval = { ttlMs: 86_400_000, default: 'manual' as const };
    const { cap } = build({
      tables: { products: { verbs: ['browse', 'update'], when: admin, chat: [] } },
      approval: { products: approval },
    });
    expect(cap('browse').spec.tables).toEqual({ products: { when: admin, offeredOn: ['api', 'mcp'] } });
    expect(cap('update').spec.tables).toEqual({ products: { when: admin, offeredOn: ['api', 'mcp'], approval } });
    expect(cap('update').spec.annotations).toMatchObject({ readOnlyHint: false });
    expect(cap('update').spec.offeredOn).toEqual(['api', 'mcp']);
    expect(cap('browse').spec.offeredOn).toEqual(['chat', 'button', 'api', 'mcp']);
    expect(cap('browse').spec.origin).toBe('framework');
    expect(tableUnitName('update', 'products')).toBe('update.products');
  });

  it('a search takes the typed message alone and ends with its answer: no follow-up', () => {
    expect(build().cap('search').spec.fill).toEqual({ text: 'message' });
  });
});

describe('entityCapabilities: browse', () => {
  it('passes the table where, the filters, the order and one row more than the page; cards of the table', async () => {
    const where = [{ field: 'category', op: '==' as const, value: 'face' }];
    const { cap, port } = build({ tables: { products: { ...PRODUCTS, where, shown: 2 } } });
    port.search.mockResolvedValueOnce([{ id: 'a', price: 1 }, { id: 'b', price: 2 }, { id: 'c', price: 3 }]);
    const result = await run(cap('browse'), {
      table: 'products',
      where: [{ field: 'price', op: '>', value: 0 }],
      orderBy: 'price',
      limit: 2,
    });
    expect(port.search).toHaveBeenCalledWith(
      productEntity,
      {
        where: [...where, { field: 'price', op: '>', value: 0 }],
        orderBy: { field: 'price', direction: 'asc' },
        page: { limit: 3, after: null },
      },
      ctx
    );
    expect(result).toMatchObject({
      structuredContent: {
        text: 'capability.browse.found',
        cards: { kind: 'products', items: [{ id: 'a' }, { id: 'b' }], shown: 2 },
        hasMore: true,
      },
    });
  });

  it("without an asked order, takes the entity's defaultSort, or the id when a reader cannot see its field", async () => {
    const orderOf = async (defaultSort: { field: string; direction?: 'asc' | 'desc' }, input = {}) => {
      const port = fakePort();
      port.search.mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }]);
      const { capabilities } = entityCapabilities({ products: { ...productEntity, defaultSort } }, { port, tables: { products: PRODUCTS }, locales });
      await run(capabilities.find((c) => c.name === 'browse')!, { table: 'products', limit: 1, ...input });
      return port.search.mock.calls[0][1].orderBy;
    };
    expect(await orderOf({ field: 'price', direction: 'desc' })).toEqual({ field: 'price', direction: 'desc' });
    // not required: an empty value is a cursor value too
    expect(await orderOf({ field: 'brandId' })).toEqual({ field: 'brandId', direction: 'asc' });
    expect(await orderOf({ field: 'price', direction: 'desc' }, { orderBy: 'name' })).toEqual({ field: 'name', direction: 'asc' });
    expect(await orderOf({ field: 'createdAt', direction: 'desc' })).toEqual({ field: 'id', direction: 'asc' });
  });

  it("gives the cards the table's buttons, gated with the table and checked against its outputSchema", async () => {
    const card = { actions: [{ name: 'problem', fields: { purchase: 'id' } }] };
    const { cap, port } = build({ tables: { products: { ...PRODUCTS, card } } });
    port.search.mockResolvedValueOnce([{ id: 'a', price: 1 }]);
    const result = await run(cap('browse'), { table: 'products' });
    expect(result).toMatchObject({ structuredContent: { cards: { items: [{ id: 'a' }], actions: card.actions } } });
    expect(v.safeParse(cap('browse').spec.outputSchema!, (result as { structuredContent: unknown }).structuredContent).success).toBe(true);
    expect(cap('browse').spec.tables).toEqual({ products: { when: admin, actions: card.actions } });
  });

  it('refuses a hidden or unlisted field, and a value of the wrong type, without calling the port', async () => {
    const { cap, port } = build();
    for (const input of [
      { table: 'products', orderBy: 'cost' },
      { table: 'products', orderBy: 'sku' },
      { table: 'products', where: [{ field: 'cost', op: '>', value: 1 }] },
      { table: 'products', where: [{ field: 'price', op: '==', value: 'cheap' }] },
    ])
      expect(await run(cap('browse'), input)).toMatchObject({ isError: true });
    expect(port.search).not.toHaveBeenCalled();
  });

  it('says so when nothing is found', async () => {
    expect(await run(build().cap('browse'), { table: 'products' })).toMatchObject({
      structuredContent: { text: 'capability.browse.empty', cards: { items: [] } },
    });
  });

  it("says the table's own line when the app's texts hold one, else the verb's", async () => {
    const context = contextOf(fakeJev(), { 'capability.browse.products.found': 'Your products:' });
    const { cap, port } = build();
    port.search.mockResolvedValueOnce([{ id: 'a', price: 1 }]);
    expect(await run(cap('browse'), { table: 'products' }, context)).toMatchObject({
      structuredContent: { text: 'Your products:' },
    });
    expect(await run(cap('browse'), { table: 'products' }, context)).toMatchObject({
      structuredContent: { text: 'capability.browse.empty' },
    });
  });
});

describe('entityCapabilities: search picks the rows to score, then ranks', () => {
  const rows: EntityRow[] = [
    { id: 'a', name: 'Rich cream', category: 'face', skin: ['dry'], brandId: 'b1' },
    { id: 'b', name: 'Body milk', category: 'body', skin: ['all'], brandId: 'b2' },
    { id: 'c', name: 'Night cream', category: 'face', skin: ['dry'], brandId: 'b1' },
  ];
  // criteria: category face (0_0), skin dry (1_0)
  const criteria = {
    [criterionId(0, 0)]: noul(0.9),
    [criterionId(0, 1)]: noul(0.1),
    [criterionId(1, 0)]: noul(0.8),
    [criterionId(1, 1)]: noul(0),
  };

  const CAP = AI_LIMITS.SEARCH_SCORED_MAX;
  /** `count` rows no criterion fits, ids from `from`. */
  const others = (count: number, from = 0): EntityRow[] =>
    Array.from({ length: count }, (_, i) => ({ id: `o${from + i}`, name: 'Body oil', category: 'body', skin: ['oily'] }));
  /** Jev's scores of a full request: `best` for the first row, 0 for the others. */
  const scoresOf = (best: number) =>
    Object.fromEntries(Array.from({ length: CAP }, (_, i) => [fitId(i), score(i === 0 ? best : 0)]));

  it('reads the rows the table offers, then one Jev call scores them all, grouped by the reference', async () => {
    const jev = fakeJev({ [fitId(0)]: score(4), [fitId(1)]: score(1), [fitId(2)]: score(3) });
    const { cap, port } = build({
      tables: { products: { ...PRODUCTS, group: 'brandId', shown: 2, where: [{ field: 'status', op: '==', value: 'live' }] } },
    });
    port.search.mockResolvedValueOnce(rows);
    port.get.mockResolvedValueOnce({ id: 'b1', name: 'Acme', slug: 'acme' });
    const context = contextOf(jev);
    const result = await run(cap('search'), { table: 'products', text: 'a face cream for dry skin' }, context);
    expect(port.search).toHaveBeenCalledExactlyOnceWith(
      productEntity,
      {
        where: [{ field: 'status', op: '==', value: 'live' }],
        orderBy: { field: 'id', direction: 'asc' },
        page: { limit: AI_LIMITS.SEARCH_READ_MAX, after: null },
        fields: ['name', 'price', 'category', 'skin', 'brandId', 'summary', 'points', 'rrp'],
      },
      context
    );
    expect(jev.call).toHaveBeenCalledTimes(1);
    expect(jev.requests[0]!.questions[fitId(0)]!.instructions).toContain('Name: Rich cream');
    expect(port.get).toHaveBeenCalledWith(brandEntity, { id: 'b1' }, context);
    expect(result).toMatchObject({
      structuredContent: {
        text: 'capability.search.found',
        cards: { kind: 'products', items: [{ id: 'a', searchScore: 4 }, { id: 'c', searchScore: 3 }], shown: 2 },
        group: { id: 'b1', label: 'Acme', card: { id: 'b1', name: 'Acme', slug: 'acme' } },
      },
    });
  });

  it('more rows than Jev scores: a first call reads the criteria over the choice fields, the rows meeting them are scored', async () => {
    const jev = fakeJev(criteria, scoresOf(4));
    const { cap, port } = build();
    port.search.mockResolvedValueOnce([...others(CAP), { id: 'z', name: 'Night cream', category: 'face', skin: ['dry'] }]);
    const result = await run(cap('search'), { table: 'products', text: 'a face cream for dry skin' }, contextOf(jev));
    // the criteria request: one noul per option of each choice field, the wildcard never asked
    expect(Object.keys(jev.requests[0]!.questions)).toEqual([
      criterionId(0, 0),
      criterionId(0, 1),
      criterionId(1, 0),
      criterionId(1, 1),
    ]);
    expect(Object.keys(jev.requests[1]!.questions)).toHaveLength(CAP);
    expect(jev.requests[1]!.questions[fitId(0)]!.instructions).toContain('Name: Night cream');
    expect(port.search).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ structuredContent: { cards: { items: [{ id: 'z' }] } } });
  });

  it('a table longer than one read: its rows under the single choices every row fills are read too', async () => {
    const jev = fakeJev(criteria, scoresOf(4));
    const { cap, port } = build({ tables: { products: { ...PRODUCTS, where: [{ field: 'status', op: '==', value: 'live' }] } } });
    port.search
      .mockResolvedValueOnce(others(AI_LIMITS.SEARCH_READ_MAX))
      .mockResolvedValueOnce([{ id: 'z', name: 'Night cream', category: 'face', skin: ['dry'] }]);
    const result = await run(cap('search'), { table: 'products', text: 'a face cream for dry skin' }, contextOf(jev));
    expect(port.search.mock.calls.map(([, query]) => query.where)).toEqual([
      [{ field: 'status', op: '==', value: 'live' }],
      [
        { field: 'status', op: '==', value: 'live' },
        { field: 'category', op: 'in', value: ['face'] },
      ],
    ]);
    expect(result).toMatchObject({ structuredContent: { cards: { items: [{ id: 'z' }] } } });
  });

  it('Jev reads the card fields', async () => {
    const jev = fakeJev({ [fitId(0)]: score(4) });
    const { cap, port } = build();
    port.search.mockResolvedValueOnce([
      { id: 'a', name: 'Balm', category: 'face', skin: [], summary: 'For dry skin', points: [{ text: 'Rich' }, { text: 'Vegan' }] },
    ]);
    await run(cap('search'), { table: 'products', text: 'a face cream for dry skin' }, contextOf(jev));
    const { instructions } = jev.requests[0]!.questions[fitId(0)]!;
    expect(instructions).toContain('Summary: For dry skin');
    expect(instructions).toContain('Points: Rich, Vegan');
  });

  it('Jev reads the prices the caller may read, on no list nor card field; never a hidden one', async () => {
    const jev = fakeJev({ [fitId(0)]: score(4), [fitId(1)]: score(4) });
    const { cap, port } = build();
    // the port leaves out of a row what the caller may not read: the second row has no price
    port.search.mockResolvedValueOnce([
      { id: 'a', name: 'Balm', category: 'face', skin: [], rrp: 48 },
      { id: 'b', name: 'Milk', category: 'face', skin: [] },
    ]);
    await run(cap('search'), { table: 'products', text: 'a face cream, 40 euros at most' }, contextOf(jev));
    expect(port.search.mock.calls[0]![1].fields).not.toContain('margin');
    const { questions } = jev.requests[0]!;
    expect(questions[fitId(0)]!.instructions).toMatch(/RRP incl\. VAT: .*48/);
    expect(questions[fitId(1)]!.instructions).not.toContain('RRP incl. VAT');
  });

  it('criteria met: a single or a multiple choice holding a value asked, or nothing', () => {
    const asked = [{ field: 'skin', op: 'array-contains-any' as const, value: ['dry', 'all'] }];
    for (const skin of [['oily', 'dry'], ['all'], 'dry', [], null, undefined, ''])
      expect(criteriaMet({ id: '1', skin }, asked)).toBe(1);
    for (const skin of [['oily'], 'oily']) expect(criteriaMet({ id: '1', skin }, asked)).toBe(0);
  });

  it('the table offers nothing: the empty text and the table empty buttons, Jev not asked', async () => {
    const jev = fakeJev();
    const { cap, port } = build({ tables: { products: { ...PRODUCTS, empty: { actions: ['openCatalogue'] } } } });
    const result = await run(cap('search'), { table: 'products', text: 'something' }, contextOf(jev));
    expect(result).toEqual({
      resultType: 'complete',
      structuredContent: { text: 'capability.search.empty', cards: { kind: 'products', items: [], shown: 3 }, group: null },
      actions: [{ name: 'openCatalogue' }],
    });
    expect(port.search).toHaveBeenCalledOnce();
    expect(jev.call).not.toHaveBeenCalled();
  });

  it("finds nothing on a table with its own empty line: the table's line", async () => {
    const empty = 'No product fits. Name the skin or the budget:';
    const context = contextOf(fakeJev(), { 'capability.search.products.empty': empty });
    const result = await run(build().cap('search'), { table: 'products', text: 'something' }, context);
    expect(result).toMatchObject({ structuredContent: { text: empty } });
  });

  it('a group the caller may not see is no group', async () => {
    const jev = fakeJev({ [fitId(0)]: score(4), [fitId(1)]: score(4), [fitId(2)]: score(4) });
    const { cap, port } = build({ tables: { products: { ...PRODUCTS, group: 'brandId' } } });
    port.search.mockResolvedValueOnce(rows);
    port.get.mockRejectedValueOnce(new DoNotDevError('Entity not found', 'not-found'));
    const result = await run(cap('search'), { table: 'products', text: 'cream' }, contextOf(jev));
    expect(result).toMatchObject({ structuredContent: { group: null } });
  });

  it('criteria: an option asked becomes in / array-contains-any with the wildcard; none asked filters nothing', () => {
    const choices = [
      { name: 'category', multiple: false, options: [{ value: 'face', label: 'Face' }] },
      { name: 'skin', multiple: true, wildcard: 'all', options: [{ value: 'dry', label: 'Dry' }] },
    ];
    const response = (a: number, b: number) => ({
      model: 'jev-test',
      answers: { [criterionId(0, 0)]: noul(a), [criterionId(1, 0)]: noul(b) },
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    expect(criteriaFilters(choices, response(0.9, 0.9))).toEqual([
      { field: 'category', op: 'in', value: ['face'] },
      { field: 'skin', op: 'array-contains-any', value: ['dry', 'all'] },
    ]);
    expect(criteriaFilters(choices, response(0.1, 0.2))).toEqual([]);
  });

  it('exclude: a gate and one question per row with the field; drops a row that contains it, and an unknown one when the gate fires', async () => {
    const scores = { [fitId(0)]: score(4), [fitId(1)]: score(4), [fitId(2)]: score(3) };
    const jev = fakeJev({ ...scores, [SEARCH_GATE_ID]: noul(0.9), [excludeId(0)]: noul(0.8), [excludeId(2)]: noul(0.1) });
    const { cap, port } = build({ tables: { products: { ...PRODUCTS, exclude: { field: 'inci' } } } });
    // inci is no list nor card field: one read of it for the scored rows
    port.search
      .mockResolvedValueOnce(rows)
      .mockResolvedValueOnce([{ id: 'a', inci: 'Aqua, Arachis hypogaea oil' }, { id: 'c', inci: 'Aqua, Glycerin' }]);
    const context = contextOf(jev);
    const result = await run(cap('search'), { table: 'products', text: 'a cream, I am allergic to peanuts' }, context);
    expect(port.search).toHaveBeenLastCalledWith(
      productEntity,
      {
        where: [{ field: 'id', op: 'in', value: ['a', 'b', 'c'] }],
        orderBy: { field: 'id', direction: 'asc' },
        page: { limit: 3, after: null },
        fields: ['inci'],
      },
      context
    );
    const questions = jev.requests[0]!.questions;
    expect(Object.keys(questions).sort()).toEqual(
      [SEARCH_GATE_ID, fitId(0), fitId(1), fitId(2), excludeId(0), excludeId(2)].sort()
    );
    expect(questions[excludeId(0)]!.instructions).toContain('INCI of this row: Aqua, Arachis hypogaea oil');
    expect(result).toMatchObject({ structuredContent: { cards: { items: [{ id: 'c' }] } } });
  });

  it('exclude: nothing named to avoid keeps every row, the unknown ones too', async () => {
    const jev = fakeJev({
      [fitId(0)]: score(4),
      [fitId(1)]: score(3),
      [fitId(2)]: score(2),
      [SEARCH_GATE_ID]: noul(0.1),
      [excludeId(0)]: noul(0),
    });
    const { cap, port } = build({ tables: { products: { ...PRODUCTS, exclude: { field: 'name' } } } });
    // name is a list field: read from the rows, no other read; a blank value is unknown
    port.search.mockResolvedValueOnce([rows[0]!, { ...rows[1]!, name: ' ' }, { ...rows[2]!, name: null }]);
    const result = await run(cap('search'), { table: 'products', text: 'a cream' }, contextOf(jev));
    expect(port.search).toHaveBeenCalledTimes(1);
    expect(Object.keys(jev.requests[0]!.questions)).not.toContain(excludeId(1));
    expect(result).toMatchObject({ structuredContent: { cards: { items: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] } } });
  });

  it('rows to score: above the cap, the most criteria met first, then the most words shared, ties in the port order', () => {
    const many = [
      { id: '1', t: 'body milk', skin: 'oily' },
      { id: '2', t: 'face cream dry', skin: 'oily' },
      { id: '3', t: 'face oil', skin: 'oily' },
      { id: '4', t: 'balm', skin: 'dry' },
    ];
    const asked = [{ field: 'skin', op: 'in' as const, value: ['dry'] }];
    const pick = (criteria: typeof asked, max: number) =>
      rowsToScore(many, (row) => String(row.t), 'dry face', criteria, max).map((row) => row.id);
    expect(pick([], 2)).toEqual(['2', '3']);
    expect(pick(asked, 2)).toEqual(['4', '2']);
    expect(pick(asked, 5)).toHaveLength(4);
  });
});

describe('entityCapabilities: extensions (extend)', () => {
  const offerRead = (ids: string[], limit = ids.length) => ({
    where: [
      { field: 'productId', op: 'in', value: ids },
      { field: 'isDefault', op: '==', value: true },
    ],
    orderBy: { field: 'id', direction: 'asc' },
    page: { limit, after: null },
    fields: Object.keys(offerEntity.fields),
  });

  it('browse: one read per extension, each row its extension visible fields or null; the schema describes it', async () => {
    const { cap, port } = build({ tables: { products: { ...PRODUCTS, extend: OFFER } } });
    port.search
      .mockResolvedValueOnce([{ id: 'a', name: 'Cream' }, { id: 'b', name: 'Milk' }])
      .mockResolvedValueOnce([
        { id: 'o1', productId: 'a', isDefault: true, priceExclVat: 25, status: 'available', createdAt: 't' },
      ]);
    const result = await run(cap('browse'), { table: 'products' });
    expect(port.search).toHaveBeenCalledTimes(2);
    expect(port.search).toHaveBeenLastCalledWith(offerEntity, offerRead(['a', 'b']), ctx);
    const content = (result as { structuredContent: { cards: { items: unknown[] } } }).structuredContent;
    expect(content.cards.items).toEqual([
      { id: 'a', name: 'Cream', offer: { priceExclVat: 25 } },
      { id: 'b', name: 'Milk', offer: null },
    ]);
    expect(v.safeParse(cap('browse').spec.outputSchema, content).success).toBe(true);
    expect(
      v.safeParse(cap('browse').spec.outputSchema, { ...content, cards: { ...content.cards, items: [{ id: 'a', offer: 3 }] } })
        .success
    ).toBe(false);
  });

  it('an extension the caller may not read is null on every row; any other failure fails the call', async () => {
    const { cap, port } = build({ tables: { products: { ...PRODUCTS, extend: OFFER } } });
    port.get.mockResolvedValue({ id: 'p1', name: 'Cream' });
    port.search.mockRejectedValueOnce(new DoNotDevError('Not allowed', 'permission-denied'));
    expect(await run(cap('get'), { table: 'products', id: 'p1' })).toMatchObject({
      structuredContent: { cards: { items: [{ id: 'p1', offer: null }] } },
    });
    port.search.mockRejectedValueOnce(new Error('db down'));
    await expect(run(cap('get'), { table: 'products', id: 'p1' })).rejects.toThrow('db down');
  });

  it('search: the extensions of the rows scored, read once, in the text Jev scores', async () => {
    const jev = fakeJev({ [fitId(0)]: score(4) });
    const { cap, port } = build({ tables: { products: { ...PRODUCTS, extend: OFFER } } });
    port.search
      .mockResolvedValueOnce([{ id: 'a', name: 'Cream' }])
      .mockResolvedValueOnce([{ id: 'o1', productId: 'a', isDefault: true, priceExclVat: 25 }]);
    const context = contextOf(jev);
    const result = await run(cap('search'), { table: 'products', text: 'a cream under 30 euros' }, context);
    expect(port.search).toHaveBeenLastCalledWith(offerEntity, offerRead(['a']), context);
    const { instructions } = jev.requests[0]!.questions[fitId(0)]!;
    expect(instructions).toContain('priceExclVat: 25');
    // the link is an id: nothing Jev can read
    expect(instructions).not.toContain('productId');
    expect(result).toMatchObject({ structuredContent: { cards: { items: [{ id: 'a', offer: { priceExclVat: 25 } }] } } });
  });

  const REQUIRED = { offer: { ...OFFER.offer, required: true } };
  /** The read of every row of a required extension. */
  const everyOffer = {
    where: [{ field: 'isDefault', op: '==', value: true }],
    orderBy: { field: 'id', direction: 'asc' },
    page: { limit: AI_LIMITS.SEARCH_READ_MAX, after: null },
    fields: Object.keys(offerEntity.fields),
  };

  it('required, browse: only the rows that have the extension, read once, with the table where and the caller filters', async () => {
    const where = [{ field: 'status', op: '==' as const, value: 'live' }];
    const { cap, port } = build({ tables: { products: { ...PRODUCTS, where, extend: REQUIRED } } });
    port.search
      .mockResolvedValueOnce([{ id: 'o1', productId: 'a', isDefault: true, priceExclVat: 25 }])
      .mockResolvedValueOnce([{ id: 'a', name: 'Cream' }, { id: 'b', name: 'Milk' }]);
    const result = await run(cap('browse'), { table: 'products', where: [{ field: 'category', op: '==', value: 'face' }] });
    expect(port.search).toHaveBeenCalledTimes(2);
    expect(port.search).toHaveBeenNthCalledWith(1, offerEntity, everyOffer, ctx);
    expect(port.search.mock.calls[1]![1].where).toEqual([
      ...where,
      { field: 'category', op: '==', value: 'face' },
    ]);
    expect(result).toMatchObject({ structuredContent: { cards: { items: [{ id: 'a', offer: { priceExclVat: 25 } }] } } });
  });

  it('required, browse: hundreds of offered rows are never sent as ids; the read goes on until the page is full', async () => {
    const { cap, port } = build({ tables: { products: { ...PRODUCTS, extend: REQUIRED } } });
    const others = Array.from({ length: AI_LIMITS.SEARCH_READ_MAX }, (_, i) => ({ id: `n${i}`, name: 'Milk', price: i }));
    port.search
      .mockResolvedValueOnce([{ id: 'o1', productId: 'a', isDefault: true, priceExclVat: 25 }])
      .mockResolvedValueOnce(others)
      .mockResolvedValueOnce([{ id: 'a', name: 'Cream', price: 900 }]);
    const result = await run(cap('browse'), { table: 'products', orderBy: 'price' });
    expect(port.search).toHaveBeenCalledTimes(3);
    const last = others.at(-1)!;
    expect(port.search.mock.calls[2]![1]).toMatchObject({
      where: [],
      page: { after: { id: last.id, orderBy: { price: last.price } } },
    });
    expect(result).toMatchObject({ structuredContent: { cards: { items: [{ id: 'a' }] }, hasMore: false } });
  });

  it('required, search: the rows are filtered before Jev, which reads the extension; none: Jev not asked', async () => {
    const jev = fakeJev({ [fitId(0)]: score(4) });
    const { cap, port } = build({ tables: { products: { ...PRODUCTS, extend: REQUIRED } } });
    port.search
      .mockResolvedValueOnce([{ id: 'o1', productId: 'a', isDefault: true, priceExclVat: 25 }])
      .mockResolvedValueOnce([{ id: 'a', name: 'Cream' }, { id: 'b', name: 'Milk' }]);
    await run(cap('search'), { table: 'products', text: 'a cream under 30 euros' }, contextOf(jev));
    expect(port.search).toHaveBeenCalledTimes(2);
    expect(jev.requests[0]!.questions[fitId(1)]).toBeUndefined();
    expect(jev.requests[0]!.questions[fitId(0)]!.instructions).toContain('priceExclVat: 25');

    const unasked = fakeJev();
    port.search.mockClear();
    await run(cap('search'), { table: 'products', text: 'a cream' }, contextOf(unasked));
    expect(port.search).toHaveBeenCalledTimes(1);
    expect(unasked.call).not.toHaveBeenCalled();
  });

  it('required: a caller who may not read the extension is offered no row; get still reads one by id', async () => {
    const { cap, port } = build({ tables: { products: { ...PRODUCTS, extend: REQUIRED } } });
    port.search.mockRejectedValueOnce(new DoNotDevError('Not allowed', 'permission-denied'));
    expect(await run(cap('browse'), { table: 'products' })).toMatchObject({ structuredContent: { cards: { items: [] } } });
    expect(port.search).toHaveBeenCalledTimes(1);
    expect(await run(cap('get'), { table: 'products', id: 'p1' })).toMatchObject({
      structuredContent: { cards: { items: [{ id: 'p1', offer: null }] } },
    });
  });

  it('update never writes an extension', async () => {
    const { cap, port } = build({ tables: { products: { verbs: ['update'], when: admin, extend: OFFER } } });
    expect(
      await run(cap('update'), { table: 'products', id: 'p1', fields: { offer: { priceExclVat: 1 } } })
    ).toMatchObject({ isError: true });
    expect(port.update).not.toHaveBeenCalled();
  });

  it('refuses a key naming a field, a link that is no reference to the table, a where on no other field', () => {
    expect(() =>
      build({
        tables: {
          products: {
            ...PRODUCTS,
            extend: {
              price: { entity: offerEntity, field: 'productId' },
              'a.b': { entity: offerEntity, field: 'productId' },
              wrong: { entity: offerEntity, field: 'priceExclVat' },
              odd: { entity: offerEntity, field: 'productId', where: { productId: 'x' } },
            },
          },
        },
      })
    ).toThrow(
      /extend: key "price"[\s\S]*extend: key "a\.b"[\s\S]*extend\.wrong: "priceExclVat" is not a reference[\s\S]*extend\.odd\.where: "productId"/
    );
  });
});

describe('entityCapabilities: get and update', () => {
  it('get reads one row by id', async () => {
    const { cap, port } = build();
    expect(await run(cap('get'), { table: 'products', id: 'p1' })).toMatchObject({
      structuredContent: { cards: { kind: 'products', items: [{ id: 'p1' }], shown: 1 } },
    });
    expect(port.get).toHaveBeenCalledWith(productEntity, { id: 'p1' }, ctx);
  });

  it('update takes only the editable fields, sends only the values given, and refuses an empty one', async () => {
    const { cap, port } = build({ tables: { products: { verbs: ['update'], when: admin } } });
    expect(await run(cap('update'), { table: 'products', id: 'p1', fields: {} })).toMatchObject({ isError: true });
    for (const never of ['sku', 'cost', 'createdAt'])
      expect(await run(cap('update'), { table: 'products', id: 'p1', fields: { [never]: 1 } })).toMatchObject({
        isError: true,
      });
    expect(port.update).not.toHaveBeenCalled();
    await run(cap('update'), { table: 'products', id: 'p1', fields: { price: 12 } });
    expect(port.update).toHaveBeenCalledWith(productEntity, { id: 'p1', values: { price: 12 } }, ctx);
  });
});

describe('entityCapabilities: CRUD errors', () => {
  it('a missing or hidden row is an issue', async () => {
    const { cap, port } = build();
    port.get.mockRejectedValueOnce(new DoNotDevError('Entity not found', 'not-found'));
    expect(await run(cap('get'), { table: 'products', id: 'x' })).toEqual({
      resultType: 'complete',
      isError: true,
      issues: [{ message: 'capability.entity.notFound' }],
    });
  });

  it('a refused role is a bare 403 (the rule is not disclosed)', async () => {
    const { cap, port } = build();
    port.get.mockRejectedValueOnce(new DoNotDevError('Not allowed: owner only on contract_notes', 'permission-denied'));
    await expect(run(cap('get'), { table: 'products', id: 'x' })).rejects.toMatchObject({
      code: 'permission-denied',
      message: 'Not allowed',
    });
  });

  it('a value the CRUD validation refuses is an issue on its field', async () => {
    const { cap, port } = build({ tables: { products: { verbs: ['update'], when: admin } } });
    port.update.mockRejectedValueOnce(
      new DoNotDevError('Validation failed', 'invalid-argument', {
        details: { validationErrors: [{ path: [{ key: 'price' }], message: 'Too low' }] },
      })
    );
    expect(await run(cap('update'), { table: 'products', id: 'p1', fields: { price: -1 } })).toMatchObject({
      isError: true,
      issues: [{ path: 'fields.price', message: 'Too low' }],
    });
  });

  it('any other failure fails the call', async () => {
    const { cap, port } = build();
    port.get.mockRejectedValueOnce(new Error('db down'));
    await expect(run(cap('get'), { table: 'products', id: 'x' })).rejects.toThrow('db down');
  });
});

describe('entityCapabilities: texts', () => {
  it('names each verb on each table after the entity, over the framework sentence', async () => {
    const { messages } = build();
    const texts = await createTexts('en', 'en', {
      framework: () => ({ 'capability.entity.search.title': '{{entities}}: find what fits' }),
      app: messages,
    });
    expect(texts.t('capability.search.products.title')).toBe('Products: find what fits');
    expect(messages.en!['capability.browse.input.table.options.products']).toBe('Products');
    expect(Object.keys(messages.en!).some((key) => key.startsWith('capability.update.'))).toBe(false);
  });
});

describe('entityCapabilities: definition problems', () => {
  it('lists every problem in one error', () => {
    expect(() =>
      build({
        tables: {
          products: {
            verbs: ['search'],
            when: admin,
            group: 'name',
            shown: 0,
            where: [{ field: 'cost', op: '<', value: 5 }],
            exclude: { field: 'price' },
            card: { actions: [{ name: 'problem', fields: { purchase: 'cost' } }] },
          },
          brands: { verbs: ['browse'], when: admin, exclude: { field: 'name' } },
          nope: { verbs: ['browse'], when: admin },
          orders: { verbs: [], when: admin },
        },
        approval: { products: { ttlMs: 1 } },
        locales: { en: {} },
      })
    ).toThrow(
      /shown must be[\s\S]*where names "cost"[\s\S]*group "name"[\s\S]*card action "problem" takes "purchase" from "cost"[\s\S]*exclude "price" is not a readable text field[\s\S]*tables\.brands: exclude, but no search[\s\S]*tables\.nope: no entity[\s\S]*tables\.orders: no verb[\s\S]*approval: "products"[\s\S]*no "entity-product" namespace/
    );
  });

  it('refuses entity names that would break the nested text', () => {
    expect(() =>
      build({ locales: { en: { ...locales.en, 'entity-product': { name: 'Pro"duct', namePlural: 'Products' } } } })
    ).toThrow(/double quote/);
  });
});
