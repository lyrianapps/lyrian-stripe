"use server";

import { cookies } from "next/headers";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/session";

/**
 * Downgrade the signed-in portal user's expired test subscription to free_trial.
 *
 * Server actions are publicly callable, so the customer is taken from the
 * billing_session cookie (never from the client), and only a subscription whose
 * period has already ended can be downgraded.
 */
export async function downgradeSubscription() {
  const sessionToken = (await cookies()).get("billing_session")?.value;
  const session = sessionToken ? await getSession(sessionToken) : null;
  if (!session) {
    return { success: false, error: "Unauthorized" };
  }

  const subscription = await prisma.subscription.findFirst({
    where: {
      billingCustomerId: session.billingCustomerId,
      status: "active",
      plan: { not: "free_trial" },
      currentPeriodEnd: { lte: new Date() },
    },
  });

  if (!subscription) {
    return { success: false, error: "No expired active subscription found" };
  }

  await prisma.$transaction([
    prisma.subscription.update({
      where: { id: subscription.id },
      data: {
        plan: "free_trial",
        status: "active",
        cancelAtPeriodEnd: false,
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(),
      },
    }),
    prisma.subscriptionEvent.create({
      data: {
        subscriptionId: subscription.id,
        type: "downgraded",
        fromPlan: subscription.plan,
        toPlan: "free_trial",
      },
    }),
  ]);

  return { success: true };
}
