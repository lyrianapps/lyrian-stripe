import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import crypto from "crypto";
import { logger } from "@/app/middleware/logger";

const log = logger.child({ module: "apiKey" });

export type ApiKeyValidationResult =
  | { valid: true; appId: string }
  | { valid: false; error: string; status: number };

type SessionValidationResult =
  | {
      valid: true;
      appId: string;
      externalUserId: string;
      billingCustomerId: string;
    }
  | { valid: false; error: string; status: number };

/**
 * API-key callers are trusted SaaS backends and may act on any user in their
 * app. Session callers are end users and may only act on themselves.
 */
export type AuthContext =
  | { appId: string; authType: "apiKey" }
  | {
      appId: string;
      authType: "session";
      externalUserId: string;
      billingCustomerId: string;
    };

type ProtectedRouteHandler = (
  req: NextRequest,
  context: AuthContext,
) => Promise<NextResponse>;

export type WithApiKeyOptions = {
  /** Accept the billing_session cookie as well as x-api-key. Default true. */
  allowSession?: boolean;
};

/**
 * Validate billing session from cookie (for internal UI)
 */
async function validateSession(
  req: NextRequest,
): Promise<SessionValidationResult> {
  const sessionToken = req.cookies.get("billing_session")?.value;

  if (!sessionToken) {
    return { valid: false, error: "No session", status: 401 };
  }

  const session = await prisma.billingSession.findUnique({
    where: { id: sessionToken },
  });

  if (!session || session.expiresAt < new Date()) {
    return { valid: false, error: "Invalid or expired session", status: 401 };
  }

  return {
    valid: true,
    appId: session.appId,
    externalUserId: session.externalUserId,
    billingCustomerId: session.billingCustomerId,
  };
}

/**
 * Resolve which externalUserId a request may act on.
 *
 * - API key: the requested ID is required and trusted.
 * - Session: the ID always comes from the session; a different requested ID
 *   is rejected so a portal user can't touch another user's billing.
 */
export function resolveExternalUserId(
  context: AuthContext,
  requested: string | null | undefined,
  missingMessage = "externalUserId required",
): { externalUserId: string } | { error: NextResponse } {
  if (context.authType === "session") {
    if (requested && requested !== context.externalUserId) {
      return {
        error: NextResponse.json({ error: "Forbidden" }, { status: 403 }),
      };
    }
    return { externalUserId: context.externalUserId };
  }

  if (!requested) {
    return {
      error: NextResponse.json({ error: missingMessage }, { status: 400 }),
    };
  }
  return { externalUserId: requested };
}

/**
 * Wrap a route handler with flexible authentication
 *
 * Accepts either:
 * - x-api-key header (for external SaaS backend server-to-server calls)
 * - billing_session cookie (for external SaaS users browsing the billing portal),
 *   unless `allowSession: false`. Session-authenticated handlers must scope
 *   user lookups with `resolveExternalUserId`.
 *
 * Usage:
 * ```ts
 * export const POST = withApiKey(async (req, { appId }) => {
 *   // appId is already validated
 *   return NextResponse.json({ success: true });
 * });
 * ```
 */
export function withApiKey(
  handler: ProtectedRouteHandler,
  { allowSession = true }: WithApiKeyOptions = {},
) {
  return async (req: NextRequest): Promise<NextResponse> => {
    // Try API key first (for external SaaS backend server-to-server calls)
    const apiKeyResult = await validateApiKey(req);
    if (apiKeyResult.valid) {
      try {
        return await handler(req, {
          appId: apiKeyResult.appId,
          authType: "apiKey",
        });
      } catch (error) {
        log.error({ err: error }, "Protected route error");
        return NextResponse.json(
          { error: "Internal server error" },
          { status: 500 },
        );
      }
    }

    if (!allowSession) {
      return NextResponse.json(
        { error: apiKeyResult.error },
        { status: apiKeyResult.status },
      );
    }

    // Fall back to session cookie (for external SaaS users browsing the billing portal)
    const sessionResult = await validateSession(req);
    if (sessionResult.valid) {
      try {
        return await handler(req, {
          appId: sessionResult.appId,
          authType: "session",
          externalUserId: sessionResult.externalUserId,
          billingCustomerId: sessionResult.billingCustomerId,
        });
      } catch (error) {
        log.error({ err: error }, "Protected route error");
        return NextResponse.json(
          { error: "Internal server error" },
          { status: 500 },
        );
      }
    }

    // Neither worked
    return NextResponse.json(
      { error: "Unauthorized: missing x-api-key or valid session" },
      { status: 401 },
    );
  };
}

/**
 * Validate API key from request header
 *
 * Usage:
 * ```ts
 * const result = await validateApiKey(request);
 * if (!result.valid) {
 *   return NextResponse.json({ error: result.error }, { status: result.status });
 * }
 * const { appId } = result;
 * ```
 */
export async function validateApiKey(
  request: NextRequest,
): Promise<ApiKeyValidationResult> {
  const apiKey = request.headers.get("x-api-key");

  if (!apiKey) {
    return {
      valid: false,
      error: "Missing x-api-key header",
      status: 401,
    };
  }

  const app = await prisma.app.findUnique({
    where: { apiKey },
    select: { id: true },
  });

  if (!app) {
    return {
      valid: false,
      error: "Invalid API key",
      status: 401,
    };
  }

  return { valid: true, appId: app.id };
}

/**
 * Generate a new API key for an app
 * Format: sk_live_<32 random hex chars>
 */
export function generateApiKey(): string {
  const randomPart = crypto.randomBytes(16).toString("hex");
  return `sk_live_${randomPart}`;
}

/**
 * Helper to create unauthorized response
 */
export function unauthorizedResponse(message: string = "Unauthorized") {
  return NextResponse.json({ error: message }, { status: 401 });
}
