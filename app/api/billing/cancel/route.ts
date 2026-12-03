import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getStripeForApp } from "@/lib/stripe";
import { resolveExternalUserId, withApiKey } from "@/lib/auth/apiKey";
import { logger } from "@/app/middleware/logger";
import { getKnownErrorResponse } from "@/lib/utils/errorHandlers";
import { z } from "zod";
import { withRateLimit } from "@/lib/middleware/rateLimit";
import { sendSubscriptionEmail } from "@/lib/email";

const log = logger.child({ route: "POST /api/billing/cancel" });

const CancelRequestSchema = z.object({
  externalUserId: z.string().min(1),
  cancelImmediately: z.boolean().optional().default(false),
});

/**
 * Cancel a Stripe subscription
 *
 * @param stripeSubscriptionId - The Stripe subscription ID to cancel
 * @param cancelImmediately - How to cancel:
 *
 *   false (default):
 *     → Sets cancel_at_period_end: true
 *     → User keeps access until their current billing period ends
 *     → No refund issued, subscription just won't renew
 *     → Good for: "I want to cancel but finish what I paid for"
 *
 *   true:
 *     → Cancels the subscription right now
 *     → User loses access immediately
 *     → May need to handle prorated refunds separately
 *     → Good for: Fraud, chargebacks, or user demands immediate cancellation
 */
async function cancelStripeSubscription(
  stripeSubscriptionId: string,
  cancelImmediately: boolean,
  appStripeSecretKey?: string | null,
): Promise<void> {
  const stripeInstance = getStripeForApp(appStripeSecretKey);
  if (cancelImmediately) {
    await stripeInstance.subscriptions.cancel(stripeSubscriptionId);
  } else {
    await stripeInstance.subscriptions.update(stripeSubscriptionId, {
      cancel_at_period_end: true,
    });
  }
}

/**
 * Cancel a subscription
 *
 * By default, cancels at period end (user keeps access until billing period ends)
 * Set cancelImmediately: true to cancel right away
 */
const cancelHandler = withApiKey(async (req: NextRequest, auth) => {
  const { appId } = auth;
  let body: unknown;

  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Malformed JSON body" }, { status: 400 });
  }

  const parsed = CancelRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid request body", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { cancelImmediately } = parsed.data;
  const resolved = resolveExternalUserId(auth, parsed.data.externalUserId);
  if ("error" in resolved) return resolved.error;
  const { externalUserId } = resolved;

  try {
    // Find the billing customer (include app for email credentials)
    const customer = await prisma.billingCustomer.findUnique({
      where: { appId_externalUserId: { appId, externalUserId } },
      include: { app: true },
    });

    if (!customer) {
      return NextResponse.json(
        { error: "Customer not found" },
        { status: 404 },
      );
    }

    // Find their active subscription
    const subscription = await prisma.subscription.findFirst({
      where: {
        billingCustomerId: customer.id,
        status: { notIn: ["canceled", "incomplete"] },
      },
    });

    if (!subscription) {
      return NextResponse.json(
        { error: "No active subscription found" },
        { status: 404 },
      );
    }

    // Check if it's a real Stripe subscription (not a local-only placeholder).
    // free_trial_ = free trial; sub_e2e_ = e2e test subscription seeded by /api/dev/e2e-setup.
    const isLocalOnlySubscription =
      subscription.stripeSubscriptionId.startsWith("free_trial_") ||
      subscription.stripeSubscriptionId.startsWith("sub_e2e_");

    if (isLocalOnlySubscription) {
      // For local-only subscriptions, mirror the real cancel behavior in the DB only —
      // cancel-at-period-end by default, immediate if requested.
      await prisma.subscription.update({
        where: { id: subscription.id },
        data: cancelImmediately
          ? { status: "canceled", accessEndsAt: new Date() }
          : { cancelAtPeriodEnd: true },
      });

      await prisma.subscriptionEvent.create({
        data: {
          subscriptionId: subscription.id,
          type: "canceled",
          fromPlan: subscription.plan,
        },
      });

      return NextResponse.json({
        success: true,
        message: cancelImmediately
          ? "Subscription canceled immediately"
          : "Subscription will cancel at end of billing period",
        cancelAtPeriodEnd: !cancelImmediately,
        currentPeriodEnd: subscription.currentPeriodEnd.toISOString(),
      });
    }

    // Cancel in Stripe
    await cancelStripeSubscription(
      subscription.stripeSubscriptionId,
      cancelImmediately,
      customer.app.stripeSecretKey,
    );

    // Update local record (webhook will also update, but good to be immediate)
    await prisma.subscription.update({
      where: { id: subscription.id },
      data: {
        cancelAtPeriodEnd: !cancelImmediately,
        ...(cancelImmediately && {
          status: "canceled",
          accessEndsAt: new Date(),
        }),
      },
    });

    if (customer.email) {
      await sendSubscriptionEmail(
        "subscription_canceled",
        {
          to: customer.email,
          appName: customer.app.name,
          planName: subscription.plan,
        },
        {
          resendApiKey: customer.app.resendApiKey,
          fromEmail: customer.app.fromEmail,
        },
      );
    }

    return NextResponse.json({
      success: true,
      message: cancelImmediately
        ? "Subscription canceled immediately"
        : "Subscription will cancel at end of billing period",
      cancelAtPeriodEnd: !cancelImmediately,
      currentPeriodEnd: subscription.currentPeriodEnd.toISOString(),
    });
  } catch (err) {
    log.error({ err }, "billing/cancel");

    const known = getKnownErrorResponse(err);
    if (known) {
      return NextResponse.json(known.body, { status: known.status });
    }

    return NextResponse.json(
      { error: "Failed to cancel subscription" },
      { status: 500 },
    );
  }
});

// Rate limited: 5 requests per minute
export const POST = withRateLimit("cancel", cancelHandler);
