/**
 * @vitest-environment node
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { Prisma } from "@/lib/generated/prisma/client";

const mockFindUnique = vi.fn();
const mockFindUniqueOrThrow = vi.fn();
const mockCreate = vi.fn();
const mockUpdate = vi.fn();

vi.mock("@/lib/prisma", () => ({
  prisma: {
    billingCustomer: {
      findUnique: mockFindUnique,
      findUniqueOrThrow: mockFindUniqueOrThrow,
      create: mockCreate,
      update: mockUpdate,
    },
  },
}));

const winner = { id: "cust_winner", email: "a@example.com" };

describe("findOrCreateBillingCustomer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns the concurrently created customer when its insert loses the race", async () => {
    mockFindUnique.mockResolvedValue(null);
    mockCreate.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "test",
      }),
    );
    mockFindUniqueOrThrow.mockResolvedValue(winner);
    const { findOrCreateBillingCustomer } =
      await import("@/lib/billing/billingCustomer");

    await expect(
      findOrCreateBillingCustomer("app_1", "user_1", "a@example.com"),
    ).resolves.toEqual(winner);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("rethrows other database errors", async () => {
    mockFindUnique.mockResolvedValue(null);
    mockCreate.mockRejectedValue(new Error("connection lost"));
    const { findOrCreateBillingCustomer } =
      await import("@/lib/billing/billingCustomer");

    await expect(
      findOrCreateBillingCustomer("app_1", "user_1"),
    ).rejects.toThrow("connection lost");
  });
});
