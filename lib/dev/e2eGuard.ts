import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";

export const E2E_SECRET_HEADER = "x-e2e-secret";

/**
 * Gate for /api/dev/e2e-* endpoints. They write billing data and mint portal
 * logins, so being enabled (ENABLE_E2E_SHORTCUTS=true) is not enough: callers
 * must also present E2E_SETUP_SECRET. Fails closed if the secret is unset.
 *
 * Returns a 404 response to send, or null when the request is allowed.
 */
export function rejectUnlessE2EAuthorized(
  req: NextRequest,
): NextResponse | null {
  const notFound = NextResponse.json({ error: "Not found" }, { status: 404 });

  if (process.env.ENABLE_E2E_SHORTCUTS !== "true") return notFound;

  const expected = process.env.E2E_SETUP_SECRET;
  const provided = req.headers.get(E2E_SECRET_HEADER);
  if (!expected || !provided) return notFound;

  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return notFound;

  return null;
}
