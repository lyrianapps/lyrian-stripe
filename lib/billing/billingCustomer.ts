import { randomBytes } from "crypto";
import { prisma } from "@/lib/prisma";
import { Prisma } from "@/lib/generated/prisma/client";

/**
 * Find the BillingCustomer for (appId, externalUserId), creating it if missing.
 *
 * Concurrent requests for a new user (e.g. the portal login and a usage/status
 * call from the SaaS backend) can both miss the lookup and both try to insert.
 * The loser hits the (appId, externalUserId) unique constraint; it re-reads the
 * winner's row instead of failing.
 *
 * When `email` is given it is stored on create and updated if it changed.
 */
export async function findOrCreateBillingCustomer(
  appId: string,
  externalUserId: string,
  email?: string,
) {
  const where = { appId_externalUserId: { appId, externalUserId } };

  let customer = await prisma.billingCustomer.findUnique({ where });
  if (!customer) {
    try {
      customer = await prisma.billingCustomer.create({
        data: {
          appId,
          externalUserId,
          email,
          // Replaced with the real Stripe customer ID at checkout.
          stripeCustomerId: `placeholder_${randomBytes(8).toString("hex")}`,
        },
      });
    } catch (err) {
      if (
        !(err instanceof Prisma.PrismaClientKnownRequestError) ||
        err.code !== "P2002"
      ) {
        throw err;
      }
      customer = await prisma.billingCustomer.findUniqueOrThrow({ where });
    }
  }

  if (email && customer.email !== email) {
    customer = await prisma.billingCustomer.update({
      where: { id: customer.id },
      data: { email },
    });
  }

  return customer;
}
