/**
 * Tests for the e2e endpoint guard and the shared JWT secret allowlist.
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

describe("verifyJWT shared-secret fallback", () => {
  const token = (iss: string) =>
    jwt.sign({ iss, sub: "user_1" }, SHARED_SECRET);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("SHARED_JWT_SECRET_APP_IDS", "legacy_app other_legacy");
  });

  it("accepts the shared secret for an allowlisted app without its own secret", async () => {
    mockAppFindUnique.mockResolvedValue({ jwtSecret: null });
    const { verifyJWT } = await import("@/lib/session");

    await expect(verifyJWT(token("legacy_app"))).resolves.toMatchObject({
      iss: "legacy_app",
    });
  });

  it("rejects the shared secret for an app that is not allowlisted", async () => {
    mockAppFindUnique.mockResolvedValue({ jwtSecret: null });
    const { verifyJWT } = await import("@/lib/session");

    await expect(verifyJWT(token("victim_app"))).rejects.toThrow();
  });

  it("rejects tokens for apps that don't exist", async () => {
    mockAppFindUnique.mockResolvedValue(null);
    const { verifyJWT } = await import("@/lib/session");

    await expect(verifyJWT(token("legacy_app"))).rejects.toThrow();
  });
});
