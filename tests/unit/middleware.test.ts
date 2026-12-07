/**
 * @vitest-environment node
 */
import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import { middleware } from "@/middleware";

describe("middleware x-request-hostname", () => {
  it("forwards the real hostname on the request, overriding a spoofed value", () => {
    const req = new NextRequest(
      "https://billing.saas-a.com/api/billing/portal",
      {
        headers: {
          host: "billing.saas-a.com:443",
          "x-request-hostname": "billing.other-tenant.com",
        },
      },
    );

    const res = middleware(req);

    // NextResponse.next({ request: { headers } }) passes overridden request
    // headers to the route handler via x-middleware-request-* headers.
    expect(res.headers.get("x-middleware-request-x-request-hostname")).toBe(
      "billing.saas-a.com",
    );
    expect(res.headers.get("x-request-hostname")).toBeNull();
  });
});
