/**
 * Tests for the e2e endpoint guard and portal JWT secret resolution.
 *
 * @vitest-environment node
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import jwt from "jsonwebtoken";

const SHARED_SECRET = "shared-secret-for-tests";

const mockAppFindUnique = vi.fn();

vi.mock("@/env", () => ({
  env: { SAAS_JWT_SECRET: "shared-secret-for-tests" },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    app: { findUnique: mockAppFindUnique },
  },
}));

vi.mock("@/app/middleware/logger", () => {
  const noop = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { logger: { ...noop, child: vi.fn(() => noop) } };
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("rejectUnlessE2EAuthorized", () => {
  function req(secret?: string) {
    return new NextRequest("http://localhost/api/dev/e2e-setup", {
      method: "POST",
      headers: secret ? { "x-e2e-secret": secret } : {},
    });
  }

  it.each([
    ["shortcuts disabled", "false", "s3cret", "s3cret"],
    ["secret not configured", "true", "", "s3cret"],
    ["header missing", "true", "s3cret", undefined],
    ["header wrong", "true", "s3cret", "nope"],
  ])("returns 404 when %s", async (_label, enabled, configured, sent) => {
    vi.stubEnv("ENABLE_E2E_SHORTCUTS", enabled);
    vi.stubEnv("E2E_SETUP_SECRET", configured);
    const { rejectUnlessE2EAuthorized } = await import("@/lib/dev/e2eGuard");

    expect(rejectUnlessE2EAuthorized(req(sent))?.status).toBe(404);
  });

  it("allows the request with the correct secret", async () => {
    vi.stubEnv("ENABLE_E2E_SHORTCUTS", "true");
    vi.stubEnv("E2E_SETUP_SECRET", "s3cret");
    const { rejectUnlessE2EAuthorized } = await import("@/lib/dev/e2eGuard");

    expect(rejectUnlessE2EAuthorized(req("s3cret"))).toBeNull();
  });
});

describe("verifyJWT secret resolution", () => {
  const APP_SECRET = "per-app-secret-for-tests";
  const token = (iss: string, secret: string) =>
    jwt.sign({ iss, sub: "user_1" }, secret);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("accepts tokens signed with the app's own secret", async () => {
    mockAppFindUnique.mockResolvedValue({ jwtSecret: APP_SECRET });
    const { verifyJWT } = await import("@/lib/session");

    await expect(verifyJWT(token("app_1", APP_SECRET))).resolves.toMatchObject({
      iss: "app_1",
    });
  });

  it("rejects the shared secret even when the app has no secret of its own", async () => {
    mockAppFindUnique.mockResolvedValue({ jwtSecret: null });
    const { verifyJWT } = await import("@/lib/session");

    await expect(verifyJWT(token("app_1", SHARED_SECRET))).rejects.toThrow();
  });

  it("rejects the shared secret for an app that has its own secret", async () => {
    mockAppFindUnique.mockResolvedValue({ jwtSecret: APP_SECRET });
    const { verifyJWT } = await import("@/lib/session");

    await expect(verifyJWT(token("app_1", SHARED_SECRET))).rejects.toThrow();
  });

  it("rejects tokens for apps that don't exist", async () => {
    mockAppFindUnique.mockResolvedValue(null);
    const { verifyJWT } = await import("@/lib/session");

    await expect(verifyJWT(token("app_1", SHARED_SECRET))).rejects.toThrow();
  });
});
