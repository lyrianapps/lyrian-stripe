import { NextRequest, NextResponse } from "next/server";
import { resolveExternalUserId, withApiKey } from "@/lib/auth/apiKey";
import { withRateLimit } from "@/lib/middleware/rateLimit";

import { logger } from "@/app/middleware/logger";
import { getCurrentUsage } from "@/lib/services/usageService";

const log = logger.child({ route: "GET /api/usage/current" });
const currentHandler = withApiKey(async (req: NextRequest, auth) => {
  const { appId } = auth;
  const yearMonth = req.nextUrl.searchParams.get("yearMonth") ?? undefined;
  const resolved = resolveExternalUserId(
    auth,
    req.nextUrl.searchParams.get("externalUserId"),
    "externalUserId is required",
  );
  if ("error" in resolved) {
    log.warn("Missing or forbidden externalUserId");
    return resolved.error;
  }
  const { externalUserId } = resolved;

  const result = await getCurrentUsage({ appId, externalUserId, yearMonth });
  log.info(
    { appId, externalUserId, used: result.used, plan: result.plan },
    "Usage queried",
  );
  return NextResponse.json(result);
});

export const GET = withRateLimit("usage", currentHandler);
