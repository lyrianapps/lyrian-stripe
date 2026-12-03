import { cookies } from "next/headers";
import { getStripeForApp } from "@/lib/stripe";
import { prisma } from "@/lib/prisma";
import { createSession } from "@/lib/session";
import { Prisma } from "@/lib/generated/prisma/client";
// ─── Types ────────────────────────────────────────────────────────────────────

export type CheckoutOutcome =
  | { result: "success" }
  | { result: "declined"; declineCode: string };

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Lookup the per-app Stripe secret key from the database. */
async function getAppStripeKey(
  appId: string | undefined,
): Promise<string | null> {
  if (!appId) return null;
  const app = await prisma.app.findUnique({
    where: { id: appId },
    select: { stripeSecretKey: true },
  });
  return app?.stripeSecretKey ?? null;
}

/**
 * Retrieve the full Stripe checkout session (with payment_intent expanded).
 * Returns null on any error so callers can fall through to success.
 */
async function retrieveStripeSession(
  sessionId: string,
  appId: string | undefined,
) {
  const stripeKey = await getAppStripeKey(appId);
  try {
    return await getStripeForApp(stripeKey).checkout.sessions.retrieve(
      sessionId,
      { expand: ["payment_intent"] },
    );
  } catch {
    return null;
  }
}

/**
 * Metered subscriptions have no upfront charge — Stripe reports
 * payment_status="unpaid" for a completed session. Treat that as success
 * unless there is an actual payment_intent error (real card decline).
 */
function resolvePaymentStatus(
  stripeSession: NonNullable<Awaited<ReturnType<typeof retrieveStripeSession>>>,
): { paymentStatus: string; declineCode: string } {
  let paymentStatus = stripeSession.payment_status as string;
  let declineCode = "declined";

  if (
    paymentStatus === "unpaid" &&
    stripeSession.status === "complete" &&
    !(
      stripeSession.payment_intent &&
      typeof stripeSession.payment_intent !== "string" &&
      stripeSession.payment_intent.last_payment_error
    )
  ) {
    paymentStatus = "no_payment_required";
  }

  if (
    paymentStatus === "unpaid" &&
    stripeSession.payment_intent &&
    typeof stripeSession.payment_intent !== "string"
  ) {
    const code =
      stripeSession.payment_intent.last_payment_error?.decline_code ??
      stripeSession.payment_intent.last_payment_error?.code;
    if (code) declineCode = code;
  }

  return { paymentStatus, declineCode };
}

/** How long after checkout creation its return link may be redeemed. */
const CHECKOUT_RETURN_MAX_AGE_SECONDS = 24 * 60 * 60;

/**
 * After checkout, reconstruct the billing_session from the Stripe session
 * metadata — even if a valid cookie already exists. This prevents a stale session
 * from a previous user/account from showing the wrong subscription on redirect.
 *
 * The checkout session ID is effectively a bearer credential (it appears in the
 * Stripe checkout URL), so a login is only issued when:
 * - the checkout actually completed,
 * - it belongs to the app whose Stripe account it was retrieved from,
 * - it is recent, and
 * - it hasn't been redeemed before (enforced by a unique column).
 */
export async function ensureBillingSession(
  sessionId: string,
  appId: string | undefined,
): Promise<{ billingType?: string } | void> {
  if (!appId) return;

  const cookieStore = await cookies();

  try {
    const stripeKey = await getAppStripeKey(appId);
    const stripeSession =
      await getStripeForApp(stripeKey).checkout.sessions.retrieve(sessionId);

    if (stripeSession.status !== "complete") return;

    const ageSeconds = Date.now() / 1000 - stripeSession.created;
    if (ageSeconds > CHECKOUT_RETURN_MAX_AGE_SECONDS) return;

    const metaAppId = stripeSession.metadata?.appId;
    const metaUserId = stripeSession.metadata?.externalUserId;
    if (!metaAppId || !metaUserId || metaAppId !== appId) return;

    let sessionToken: string;
    try {
      sessionToken = await createSession(
        { appId: metaAppId, externalUserId: metaUserId },
        { checkoutSessionId: stripeSession.id },
      );
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === "P2002"
      ) {
        // Already redeemed — don't mint another login from the same link.
        return;
      }
      throw err;
    }

    cookieStore.set("billing_session", sessionToken, {
      httpOnly: true,
      secure: process.env.BILLING_APP_URL?.startsWith("https://") ?? false,
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60,
    });

    return { billingType: stripeSession.metadata?.billingType ?? undefined };
  } catch {
    // Best-effort — /subscription will redirect to /unauthorized if it fails.
  }
}

/**
 * Determine whether a checkout resulted in a success or a card decline.
 *
 * In test environments (ENABLE_E2E_SHORTCUTS=true), _test_payment_status and
 * _test_decline_code query params short-circuit the Stripe API call so tests
 * don't need real Stripe sessions.
 */
export async function resolveCheckoutOutcome(
  sessionId: string,
  appId: string | undefined,
  testOverrides?: { paymentStatus?: string; declineCode?: string },
): Promise<CheckoutOutcome> {
  // Test shortcut: skip the Stripe API call entirely.
  if (testOverrides?.paymentStatus) {
    if (testOverrides.paymentStatus === "unpaid") {
      return {
        result: "declined",
        declineCode: testOverrides.declineCode ?? "declined",
      };
    }
    return { result: "success" };
  }

  const stripeSession = await retrieveStripeSession(sessionId, appId);

  // If we can't retrieve the session, fall through to success — the webhook
  // is the source of truth for subscription state.
  if (!stripeSession) return { result: "success" };

  const { paymentStatus, declineCode } = resolvePaymentStatus(stripeSession);

  if (paymentStatus === "unpaid") {
    return { result: "declined", declineCode };
  }

  return { result: "success" };
}
