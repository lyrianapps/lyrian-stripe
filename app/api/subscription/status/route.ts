import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { resolveExternalUserId, withApiKey } from "@/lib/auth/apiKey";
import { withRateLimit } from "@/lib/middleware/rateLimit";
import { getClientIdentifierWithUser } from "@/lib/rateLimit";
import { Plan } from "@/lib/generated/prisma/enums";
import {
  SubscriptionRow,
  selectBestSubscription,
  isExpired,
  buildCancellationMessage,
} from "@/lib/subscription/statusLogic";

/**
 * Get subscription status for a user
 *
 * GET /api/subscription/status?appId=xxx&externalUserId=xxx
 * Header: x-api-key: <your-api-key>
 *
 * Responses:
 * - Active:   { plan: "pro", status: "active" }
 * - Expired:  { plan: "free_trial", status: "expired", expiredAt: "...", previousPlan: "pro", previousStatus: "canceled" }
 * - Default:  { plan: "free_trial", status: "trialing" }  (unknown user or no subscription)
 */

// =============================================================================
// Data access
// =============================================================================

async function fetchSubscriptions(
  appId: string,
  externalUserId: string,
): Promise<{ notFound: true } | { appMissing: true } | SubscriptionRow[]> {
  const billingCustomer = await prisma.billingCustomer.findUnique({
    where: { appId_externalUserId: { appId, externalUserId } },
    include: {
      app: { select: { id: true } },
      subscriptions: {
        where: { status: { not: "incomplete" } },
        orderBy: { updatedAt: "desc" },
        select: {
          plan: true,
          status: true,
          currentPeriodEnd: true,
          cancelAtPeriodEnd: true,
          accessEndsAt: true,
        },
      },
    },
  });

  if (!billingCustomer) return { notFound: true };
  if (!billingCustomer.app) return { appMissing: true };
  return billingCustomer.subscriptions;
}

// =============================================================================
// Response builders
// =============================================================================

function buildExpiredResponse(subscription: SubscriptionRow) {
  return NextResponse.json({
    plan: "free_trial" as Plan,
    status: "expired",
    expiredAt: subscription.accessEndsAt ?? subscription.currentPeriodEnd,
    previousPlan: subscription.plan,
    previousStatus: subscription.status,
  });
}

function buildActiveResponse(subscription: SubscriptionRow) {
  const accessEnd = subscription.accessEndsAt ?? subscription.currentPeriodEnd;
  return NextResponse.json({
    plan: subscription.plan,
    status: subscription.status,
    ...(subscription.cancelAtPeriodEnd && {
      cancellation: {
        scheduledAt: accessEnd,
        message: buildCancellationMessage(accessEnd),
      },
    }),
  });
}

// =============================================================================
// Handler
// =============================================================================

const statusHandler = withApiKey(async (request: NextRequest, auth) => {
  const { appId } = auth;
  const resolved = resolveExternalUserId(
    auth,
    request.nextUrl.searchParams.get("externalUserId"),
  );
  if ("error" in resolved) return resolved.error;
  const { externalUserId } = resolved;

  const result = await fetchSubscriptions(appId, externalUserId);

  if ("appMissing" in result) {
    return NextResponse.json({ error: "App not found" }, { status: 404 });
  }
  if ("notFound" in result || result.length === 0) {
    // No customer row yet, or customer exists but has no subscription — treat
    // as free trial by default. Matches the fallback in usageService, which
    // uses "free_trial" as the implicit plan for un-subscribed users. Lets
    // newly signed-up users show a consistent state without a signup hook.
    return NextResponse.json({ plan: "free_trial", status: "trialing" });
  }

  const subscription = selectBestSubscription(result);

  if (isExpired(subscription, new Date())) {
    return buildExpiredResponse(subscription);
  }

  return buildActiveResponse(subscription);
});

// Rate limited: 60 requests per minute PER USER (not shared across all users)
export const GET = withRateLimit(
  "status",
  statusHandler,
  getClientIdentifierWithUser,
);
