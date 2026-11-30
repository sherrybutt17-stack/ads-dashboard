/**
 * Verispend billing: one verified Stripe event, handled exactly once.
 *
 * The route (`/api/webhooks/stripe`) has already checked the signature and the
 * mode. Here an event is claimed by id (a repeat delivery is a "duplicate"),
 * tied to an agency that has an `agency_billing` row, and turned into a
 * refresh from Stripe. Only the ids in the body are used: every state is
 * re-read from Stripe, so events may arrive in any order, twice, or late.
 *
 * An event for anyone else — a customer this app never made, Reflexion's live
 * subscription once both share an account — is "ignored" and answered 200.
 */
import { AGENCY_META, WEBHOOK_EVENTS, verispendMode } from "./config";
import {
  claimStripeEvent,
  finishStripeEvent,
  getAgencyBillingByCustomer,
  releaseStripeEvent,
} from "./store";
import { applyCheckoutSession, isUuid, readAgencyBillingStrict, refreshAgencyFromStripe } from "./sync";
import type { VsEvent } from "./stripe";

export const HANDLED_EVENT_TYPES: ReadonlySet<string> = new Set<string>(WEBHOOK_EVENTS);

export type WebhookOutcome = { outcome: "processed" | "duplicate" | "ignored"; agencyId: string | null };

/** A Stripe id field: a string, or an expanded object carrying one. */
function idOf(v: unknown): string | null {
  if (typeof v === "string" && v) return v;
  if (v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string") return (v as { id: string }).id;
  return null;
}

function metadataAgency(obj: Record<string, unknown>): string | null {
  const meta = obj.metadata;
  if (!meta || typeof meta !== "object") return null;
  const v = (meta as Record<string, unknown>)[AGENCY_META];
  return isUuid(v) ? v : null;
}

/** Throws on a database error, so the event is retried rather than dropped. */
async function agencyByCustomer(customerId: string | null): Promise<string | null> {
  if (!customerId) return null;
  return (await getAgencyBillingByCustomer(customerId))?.agencyId ?? null;
}

/** The agency an event concerns, only if it has an `agency_billing` row. */
async function resolveAgency(event: VsEvent): Promise<string | null> {
  const obj = event.data.object as Record<string, unknown>;
  let agencyId: string | null = null;

  if (event.type === "checkout.session.completed") {
    // Both the reference and the metadata are set by `startCheckout`; both must agree.
    const ref = obj.client_reference_id;
    if (isUuid(ref) && metadataAgency(obj) === ref) agencyId = ref;
  } else if (event.type.startsWith("customer.subscription.")) {
    agencyId = metadataAgency(obj) ?? (await agencyByCustomer(idOf(obj.customer)));
  } else if (event.type.startsWith("invoice.")) {
    agencyId = await agencyByCustomer(idOf(obj.customer));
  } else if (event.type === "customer.updated") {
    agencyId = await agencyByCustomer(idOf(obj.id));
  } else if (event.type === "payment_method.attached") {
    agencyId = await agencyByCustomer(idOf(obj.customer));
  } else if (event.type === "payment_method.detached") {
    // Detached: the object no longer names its customer; the previous value does.
    agencyId = await agencyByCustomer(idOf(event.data.previous_attributes?.customer));
  }

  if (!agencyId) return null;
  return (await readAgencyBillingStrict(agencyId)) ? agencyId : null;
}

/**
 * Unhandled type → ignored (nothing claimed). Repeat → duplicate. No agency, or
 * an agency without a row → ignored (claimed, so a repeat is a duplicate).
 * `checkout.session.completed` → `applyCheckoutSession`; everything else →
 * `refreshAgencyFromStripe` (with a quantity sync on `customer.subscription.created`).
 *
 * On any failure the claim is released and the error rethrown: the route
 * answers 500 and Stripe delivers the event again.
 */
export async function handleStripeEvent(event: VsEvent): Promise<WebhookOutcome> {
  if (!HANDLED_EVENT_TYPES.has(event.type)) return { outcome: "ignored", agencyId: null };
  // The route checks this too; an event from the other mode names ids this key cannot read.
  const mode = verispendMode();
  if (!mode || event.livemode !== (mode === "live")) return { outcome: "ignored", agencyId: null };

  const claim = await claimStripeEvent({ id: event.id, type: event.type, livemode: event.livemode });
  if (claim === "duplicate") return { outcome: "duplicate", agencyId: null };

  try {
    const agencyId = await resolveAgency(event);
    if (!agencyId) {
      await finishStripeEvent(event.id, null);
      return { outcome: "ignored", agencyId: null };
    }

    if (event.type === "checkout.session.completed") {
      await applyCheckoutSession(agencyId, event.data.object.id);
    } else {
      await refreshAgencyFromStripe(agencyId, { syncQuantity: event.type === "customer.subscription.created" });
    }

    await finishStripeEvent(event.id, agencyId);
    return { outcome: "processed", agencyId };
  } catch (err) {
    await releaseStripeEvent(event.id).catch((e) =>
      console.error(`[verispend] could not release Stripe event ${event.id}:`, e),
    );
    throw err;
  }
}
