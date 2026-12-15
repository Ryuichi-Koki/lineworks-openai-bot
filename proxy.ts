import { NextRequest, NextResponse } from "next/server";

// This branch may be made reachable by LINE only after explicit approval.
// Even then, expose only the signed callback and separately authenticated test
// controls. Legacy billing, customer replies and staff tools stay inaccessible.
export function proxy(request: NextRequest) {
  const isolated = process.env.VERCEL_ENV === "preview" && process.env.LINE_DRAFT_INTERNAL_TEST_ENABLED === "true";
  if (!isolated) return NextResponse.next();
  const path = request.nextUrl.pathname;
  const allowed = path === "/api/line/drafts/callback" || path === "/api/internal/line-drafts/live-test" ||
    ((request.method === "GET" || request.method === "HEAD") && (path === "/preview/line-drafts/live" || path.startsWith("/_next/static/")));
  return allowed ? NextResponse.next() : new NextResponse(null,{status:404,headers:{"Cache-Control":"no-store"}});
}

export const config = { matcher: "/:path*" };
