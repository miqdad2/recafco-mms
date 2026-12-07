import { NextResponse, type NextRequest } from "next/server";

import { SESSION_COOKIE_NAME } from "@/lib/auth/constants";

export const dynamic = "force-dynamic";

/**
 * The browser still holds a session cookie, but the session was revoked
 * (password reset, "Revoke sessions", deactivation) or has expired. Pages
 * cannot delete cookies, so requireUser() sends the browser here: the cookie
 * is removed and the user lands on the sign-in page. Without this, the proxy
 * would keep sending a cookie holder from /login back to /dashboard.
 * Touches nothing but the browser's own cookie.
 */
export function GET(request: NextRequest) {
  const url = request.nextUrl.clone();
  url.pathname = "/login";
  url.search = "?error=session-ended";
  const response = NextResponse.redirect(url);
  response.cookies.set(SESSION_COOKIE_NAME, "", { httpOnly: true, sameSite: "lax", path: "/", maxAge: 0 });
  return response;
}
