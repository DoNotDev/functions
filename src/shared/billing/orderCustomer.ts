// packages/functions/src/shared/billing/orderCustomer.ts

/**
 * @fileoverview StripeOrder Customer binding
 * @description Writes the app's authoritative delivery destination and tax ID to the
 * Stripe Customer before a StripeOrder session is created (`ResolvedOrderSession`
 * `shipping` / `taxId`), records what was bound in the session metadata, and reads back
 * at payment whether Stripe issued the order to it (`OrderHookContext.customerBinding`).
 * When Checkout collects no shipping address, Stripe Tax uses the Customer's shipping
 * address as the tax location (then its billing address); reverse charge follows the
 * Customer's tax IDs.
 *
 * @version 0.2.4
 * @since 0.2.4
 * @author AMBROISE PARK Consulting
 */

import type Stripe from 'stripe';

import type {
  CustomerTaxIdInput,
  OrderCustomerBinding,
  OrderDestination,
} from '@donotdev/core/server';

/** Session metadata key: fingerprint of the bound delivery destination (`session.shipping`). */
export const ORDER_SHIPPING_METADATA_KEY = 'orderShipping';

/** Session metadata key: the bound tax ID (`type:value`, or `none`) (`session.taxId`). */
export const ORDER_TAX_ID_METADATA_KEY = 'orderTaxId';

/** Metadata value of a bound "no tax ID" (Stripe drops empty metadata values). */
const NO_TAX_ID = 'none';

/**
 * A tax ID as a Stripe Customer holds it.
 *
 * @version 0.2.4
 * @since 0.2.4
 * @author AMBROISE PARK Consulting
 */
export interface CustomerTaxId {
  /** Stripe TaxId ID (`txi_...`) */
  id: string;
  type: string;
  value: string;
}

/**
 * Customer writes a StripeOrder needs when `resolveLineItems` returns `session.shipping`
 * or `session.taxId` (`StripeSessionProvider.customers`). Apps that keep the Customer's
 * tax ID in their own store persist it in `createTaxId` / `deleteTaxId`.
 *
 * @example
 * ```typescript
 * const provider: StripeSessionProvider = {
 *   createStripeSession: ...,
 *   retrieveTaxRate: ...,
 *   customers: createStripeCustomerSync(stripe),
 * };
 * ```
 *
 * @version 0.2.4
 * @since 0.2.4
 * @author AMBROISE PARK Consulting
 */
export interface StripeCustomerSync {
  /** Replace the Customer's `shipping` (name + address). */
  updateShipping(customerId: string, shipping: OrderDestination): Promise<void>;
  /** Every tax ID of the Customer. */
  listTaxIds(customerId: string): Promise<CustomerTaxId[]>;
  /** Attach a tax ID to the Customer; returns its ID (`txi_...`). */
  createTaxId(
    customerId: string,
    taxId: CustomerTaxIdInput
  ): Promise<{ id: string }>;
  /** Remove a tax ID from the Customer. */
  deleteTaxId(customerId: string, taxIdId: string): Promise<void>;
}

/** Stripe address param of a destination: absent optional fields are sent empty (Stripe clears them). */
function toStripeAddress(
  address: OrderDestination['address']
): Stripe.AddressParam {
  return {
    line1: address.line1,
    line2: address.line2 ?? '',
    postal_code: address.postalCode,
    city: address.city,
    state: address.state ?? '',
    country: address.country,
  };
}

/**
 * {@link StripeCustomerSync} over a Stripe client (framework entry points).
 *
 * @param stripe - Stripe client (API version pinned by `initStripe`)
 * @returns Customer writes for `StripeSessionProvider.customers`
 *
 * @version 0.2.4
 * @since 0.2.4
 * @author AMBROISE PARK Consulting
 */
export function createStripeCustomerSync(stripe: Stripe): StripeCustomerSync {
  return {
    async updateShipping(customerId, shipping) {
      await stripe.customers.update(customerId, {
        shipping: { name: shipping.name, address: toStripeAddress(shipping.address) },
      });
    },
    async listTaxIds(customerId) {
      const taxIds: CustomerTaxId[] = [];
      for await (const taxId of stripe.customers.listTaxIds(customerId, {
        limit: 100,
      })) {
        taxIds.push({ id: taxId.id, type: taxId.type, value: taxId.value });
      }
      return taxIds;
    },
    async createTaxId(customerId, taxId) {
      const created = await stripe.customers.createTaxId(customerId, {
        // Validated as a Stripe tax ID type shape (assertResolvedOrderSession); stripe@20 types it as a closed enum
        type: taxId.type as Stripe.CustomerCreateTaxIdParams.Type,
        value: taxId.value,
      });
      return { id: created.id };
    },
    async deleteTaxId(customerId, taxIdId) {
      await stripe.customers.deleteTaxId(customerId, taxIdId);
    },
  };
}

/**
 * Make the Customer's tax IDs exactly `wanted`: delete every other tax ID (first), then
 * create `wanted` when the Customer does not hold it already (same type and value).
 * `null` removes them all.
 *
 * @param customers - Customer writes
 * @param customerId - Stripe Customer ID
 * @param wanted - The tax ID the Customer must hold, or null for none
 * @returns The Customer's tax ID afterwards, or null
 *
 * @version 0.2.4
 * @since 0.2.4
 * @author AMBROISE PARK Consulting
 */
export async function syncCustomerTaxId(
  customers: StripeCustomerSync,
  customerId: string,
  wanted: CustomerTaxIdInput | null
): Promise<{ id: string } | null> {
  let kept: string | null = null;
  for (const taxId of await customers.listTaxIds(customerId)) {
    if (
      wanted &&
      kept === null &&
      taxId.type === wanted.type &&
      taxId.value === wanted.value
    ) {
      kept = taxId.id;
      continue;
    }
    await customers.deleteTaxId(customerId, taxId.id);
  }
  if (kept !== null) return { id: kept };
  return wanted ? customers.createTaxId(customerId, wanted) : null;
}

/** Destination fields as compared: absent and null optional fields are equal (''). */
type DestinationFields = [string, string, string, string, string, string, string];

async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text)
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('');
}

const fingerprint = (fields: DestinationFields) =>
  sha256Hex(JSON.stringify(fields));

/**
 * Fingerprint of a delivery destination, as stored in the session metadata
 * ({@link ORDER_SHIPPING_METADATA_KEY}): SHA-256 of its fields (no address in metadata).
 *
 * @version 0.2.4
 * @since 0.2.4
 * @author AMBROISE PARK Consulting
 */
export function orderDestinationFingerprint(
  destination: OrderDestination
): Promise<string> {
  const { name, address } = destination;
  return fingerprint([
    name,
    address.line1,
    address.line2 ?? '',
    address.postalCode,
    address.city,
    address.state ?? '',
    address.country,
  ]);
}

/** A Stripe shipping record (invoice `customer_shipping`, Customer `shipping`). */
interface StripeShipping {
  name?: string | null;
  address?: Stripe.Address | null;
}

function stripeShippingFingerprint(
  shipping: StripeShipping | null
): Promise<string> | null {
  const address = shipping?.address;
  if (!shipping?.name || !address) return null;
  return fingerprint([
    shipping.name,
    address.line1 ?? '',
    address.line2 ?? '',
    address.postal_code ?? '',
    address.city ?? '',
    address.state ?? '',
    address.country ?? '',
  ]);
}

/** Metadata value of a bound tax ID ({@link ORDER_TAX_ID_METADATA_KEY}). */
export function orderTaxIdMetadata(taxId: CustomerTaxIdInput | null): string {
  return taxId ? `${taxId.type}:${taxId.value}` : NO_TAX_ID;
}

/**
 * Session metadata recording what the checkout bound: only the keys of the options set.
 *
 * @version 0.2.4
 * @since 0.2.4
 * @author AMBROISE PARK Consulting
 */
export async function orderBindingMetadata(session: {
  shipping?: OrderDestination;
  taxId?: CustomerTaxIdInput | null;
}): Promise<Record<string, string>> {
  return {
    ...(session.shipping && {
      [ORDER_SHIPPING_METADATA_KEY]: await orderDestinationFingerprint(
        session.shipping
      ),
    }),
    ...(session.taxId !== undefined && {
      [ORDER_TAX_ID_METADATA_KEY]: orderTaxIdMetadata(session.taxId),
    }),
  };
}

/**
 * Metadata without the binding keys: only the checkout writes them, from what it bound
 * (a client value would fake a binding the webhook then checks).
 *
 * @version 0.2.4
 * @since 0.2.4
 * @author AMBROISE PARK Consulting
 */
export function withoutBindingMetadata(
  metadata: Record<string, string>
): Record<string, string> {
  const rest = { ...metadata };
  delete rest[ORDER_SHIPPING_METADATA_KEY];
  delete rest[ORDER_TAX_ID_METADATA_KEY];
  return rest;
}

function idOf(value: string | { id: string } | null): string | null {
  if (value === null) return null;
  return typeof value === 'string' ? value : value.id;
}

/**
 * At payment: whether Stripe issued the order to what the checkout bound. Reads the
 * session's invoice (`customer_shipping` / `customer_tax_ids`, frozen at finalization),
 * or the Customer when the session has no invoice. Undefined when the session bound
 * nothing (no Stripe call).
 *
 * @param stripe - Stripe client
 * @param session - Paid Checkout Session
 * @returns The binding verdict, or undefined
 *
 * @version 0.2.4
 * @since 0.2.4
 * @author AMBROISE PARK Consulting
 */
export async function readOrderCustomerBinding(
  stripe: Stripe,
  session: Stripe.Checkout.Session
): Promise<OrderCustomerBinding | undefined> {
  const metadata = session.metadata ?? {};
  const boundShipping = metadata[ORDER_SHIPPING_METADATA_KEY];
  const boundTaxId = metadata[ORDER_TAX_ID_METADATA_KEY];
  if (boundShipping === undefined && boundTaxId === undefined) return undefined;

  let shipping: StripeShipping | null = null;
  let taxIds: Array<{ type: string; value: string | null }> = [];
  const invoiceId = idOf(session.invoice);
  const customerId = idOf(session.customer);
  if (invoiceId) {
    const invoice = await stripe.invoices.retrieve(invoiceId);
    shipping = invoice.customer_shipping;
    taxIds = invoice.customer_tax_ids ?? [];
  } else if (customerId) {
    const customer = await stripe.customers.retrieve(customerId, {
      expand: ['tax_ids'],
    });
    if (!customer.deleted) {
      shipping = customer.shipping;
      taxIds = customer.tax_ids?.data ?? [];
    }
  }

  const binding: OrderCustomerBinding = {};
  if (boundShipping !== undefined) {
    binding.shipping =
      (await stripeShippingFingerprint(shipping)) === boundShipping
        ? 'match'
        : 'mismatch';
  }
  if (boundTaxId !== undefined) {
    const held = taxIds.map((t) => `${t.type}:${t.value ?? ''}`);
    binding.taxId = (
      boundTaxId === NO_TAX_ID
        ? held.length === 0
        : held.length === 1 && held[0] === boundTaxId
    )
      ? 'match'
      : 'mismatch';
  }
  return binding;
}
