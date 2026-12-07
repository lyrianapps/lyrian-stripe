/**
 * Tests for the downgrade server action's session scoping.
 *
 * @vitest-environment node
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

const mockSubscriptionFindFirst = vi.fn();
const mockTransaction = vi.fn();
const mockGetSession = vi.fn();
let cookieValue: string | undefined;

vi.mock("@/lib/prisma", () => ({
  prisma: {
    subscription: { findFirst: mockSubscriptionFindFirst, update: vi.fn() },
    subscriptionEvent: { create: vi.fn() },
    $transaction: mockTransaction,
  },
}));

vi.mock("@/lib/session", () => ({ getSession: mockGetSession }));

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: () => (cookieValue ? { value: cookieValue } : undefined),
  })),
}));

describe("downgradeSubscription server action", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cookieValue = undefined;
  });

  it("refuses without a billing session", async () => {
    const { downgradeSubscription } = await import("@/app/actions/downgrade");

    expect(await downgradeSubscription()).toEqual({
      success: false,
      error: "Unauthorized",
    });
    expect(mockSubscriptionFindFirst).not.toHaveBeenCalled();
  });

  it("only touches the session customer's expired subscription", async () => {
    cookieValue = "bs_abc";
    mockGetSession.mockResolvedValue({ billingCustomerId: "cust_self" });
    mockSubscriptionFindFirst.mockResolvedValue(null);
    const { downgradeSubscription } = await import("@/app/actions/downgrade");

    const result = await downgradeSubscription();

    expect(result.success).toBe(false);
    expect(mockSubscriptionFindFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({
        billingCustomerId: "cust_self",
        currentPeriodEnd: { lte: expect.any(Date) },
      }),
    });
    expect(mockTransaction).not.toHaveBeenCalled();
  });
});
