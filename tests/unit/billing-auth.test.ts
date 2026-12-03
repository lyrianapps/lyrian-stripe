/**
 * Tests for billing-portal auth scoping and checkout-return login minting.
 *
 * @vitest-environment node
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const mockAppFindUnique = vi.fn();
const mockBillingSessionFindUnique = vi.fn();
const mockCheckoutRetrieve = vi.fn();
const mockCreateSession = vi.fn();
const mockCookieSet = vi.fn();

vi.mock("@/lib/prisma", () => ({
  prisma: {
    app: { findUnique: mockAppFindUnique },
    billingSession: { findUnique: mockBillingSessionFindUnique },
  },
}));

vi.mock("@/lib/stripe", () => ({
  getStripeForApp: vi.fn(() => ({
    checkout: { sessions: { retrieve: mockCheckoutRetrieve } },
  })),
}));

vi.mock("@/lib/session", () => ({ createSession: mockCreateSession }));

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({ set: mockCookieSet })),
}));

vi.mock("@/app/middleware/logger", () => {
  const noop = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { logger: { ...noop, child: vi.fn(() => noop) } };
});

function cookieRequest(url: string) {
  return new NextRequest(url, {
    headers: { cookie: "billing_session=bs_victim_session" },
  });
}

describe("withApiKey session scoping", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAppFindUnique.mockResolvedValue(null); // no x-api-key match
    mockBillingSessionFindUnique.mockResolvedValue({
      id: "bs_victim_session",
      appId: "app_1",
      externalUserId: "user_a",
      billingCustomerId: "cust_a",
      expiresAt: new Date(Date.now() + 60_000),
    });
  });

  async function callScoped(requested: string | null) {
    const { withApiKey, resolveExternalUserId } =
      await import("@/lib/auth/apiKey");
    const handler = withApiKey(async (_req, auth) => {
      const resolved = resolveExternalUserId(auth, requested);
      if ("error" in resolved) return resolved.error;
      return NextResponse.json({ externalUserId: resolved.externalUserId });
    });
    return handler(cookieRequest("http://localhost/api/x"));
  }

  it("rejects a session user targeting another user", async () => {
    const res = await callScoped("user_b");
    expect(res.status).toBe(403);
  });

  it("uses the session's own user when none or the same is requested", async () => {
    for (const requested of [null, "user_a"]) {
      const res = await callScoped(requested);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ externalUserId: "user_a" });
    }
  });

  it("rejects session cookies on API-key-only routes", async () => {
    const { withApiKey } = await import("@/lib/auth/apiKey");
    const inner = vi.fn();
    const handler = withApiKey(inner, { allowSession: false });

    const res = await handler(cookieRequest("http://localhost/api/x"));

    expect(res.status).toBe(401);
    expect(inner).not.toHaveBeenCalled();
  });
});

describe("ensureBillingSession", () => {
  const completeSession = {
    id: "cs_test_123",
    status: "complete",
    created: Math.floor(Date.now() / 1000) - 60,
    metadata: { appId: "app_1", externalUserId: "user_a" },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockAppFindUnique.mockResolvedValue({ stripeSecretKey: null });
    mockCreateSession.mockResolvedValue("bs_new");
  });

  it("issues a single-use login for a completed checkout of the same app", async () => {
    mockCheckoutRetrieve.mockResolvedValue(completeSession);
    const { ensureBillingSession } =
      await import("@/lib/checkout/resolveCheckoutOutcome");

    await ensureBillingSession("cs_test_123", "app_1");

    expect(mockCreateSession).toHaveBeenCalledWith(
      { appId: "app_1", externalUserId: "user_a" },
      { checkoutSessionId: "cs_test_123" },
    );
    expect(mockCookieSet).toHaveBeenCalledWith(
      "billing_session",
      "bs_new",
      expect.anything(),
    );
  });

  it.each([
    ["checkout not completed", { ...completeSession, status: "open" }, "app_1"],
    ["missing appId", completeSession, undefined],
    ["appId mismatch", completeSession, "app_2"],
    [
      "stale checkout",
      { ...completeSession, created: Math.floor(Date.now() / 1000) - 2 * 86400 },
      "app_1",
    ],
  ])("does not issue a login when %s", async (_label, session, appId) => {
    mockCheckoutRetrieve.mockResolvedValue(session);
    const { ensureBillingSession } =
      await import("@/lib/checkout/resolveCheckoutOutcome");

    await ensureBillingSession("cs_test_123", appId);

    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockCookieSet).not.toHaveBeenCalled();
  });

  it("does not issue a login when the link was already redeemed", async () => {
    const { Prisma } = await import("@/lib/generated/prisma/client");
    mockCheckoutRetrieve.mockResolvedValue(completeSession);
    mockCreateSession.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "test",
      }),
    );
    const { ensureBillingSession } =
      await import("@/lib/checkout/resolveCheckoutOutcome");

    await ensureBillingSession("cs_test_123", "app_1");

    expect(mockCookieSet).not.toHaveBeenCalled();
  });
});
