import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import type { AuthError, User } from "@supabase/supabase-js";
import type { Database } from "@/types/database";

// How long the middleware waits for Supabase auth before giving up. Supabase
// holds a refresh that collides with another refresh of the same session for
// about 5 s before answering 409, so the old 5 s limit gave up just before the
// answer arrived, threw away the refreshed cookies and left the browser on the
// old token, which made its next request refresh again.
const AUTH_TIMEOUT_MS = 7000;

// How long a client should wait before retrying after Supabase said "slow
// down". The refresh rate limit is counted per IP, so a short pause is enough.
const RATE_LIMIT_RETRY_AFTER_SECONDS = 10;

type AuthOutcome =
  | { kind: "ok"; user: User | null }
  | { kind: "timeout" }
  // Supabase refused the refresh for a reason that says "try again later",
  // not "this session is bad": rate limited (429), a concurrent refresh of the
  // same session (409), or Supabase/gateway trouble (5xx, network).
  | { kind: "backoff"; error: AuthError };

function isBackoffError(error: AuthError): boolean {
  const status = error.status ?? 0;
  return (
    status === 429 ||
    error.code === "over_request_rate_limit" ||
    status === 409 ||
    error.code === "conflict" ||
    error.name === "AuthRetryableFetchError" ||
    status >= 500
  );
}

function isApiRequest(request: NextRequest) {
  return request.nextUrl.pathname.startsWith("/api/");
}

export async function updateSession(request: NextRequest) {
  // Skip auth middleware if Supabase isn't configured yet
  if (
    !process.env.NEXT_PUBLIC_SUPABASE_URL ||
    !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  ) {
    return NextResponse.next({ request });
  }

  // Don't auth-check the down page — it must always be reachable
  if (request.nextUrl.pathname === "/down") {
    return NextResponse.next({ request });
  }

  // Redirect /signup → /waitlist when signup is disabled (e.g. during outages).
  // Toggle via SIGNUP_DISABLED=1 in Vercel env vars — no code change needed.
  if (process.env.SIGNUP_DISABLED === "1" && request.nextUrl.pathname === "/signup") {
    const url = request.nextUrl.clone();
    url.pathname = "/waitlist";
    return NextResponse.redirect(url);
  }

  // Waitlist is retired — signups are open. Redirect anyone who lands on
  // /waitlist directly to the signup page.
  if (request.nextUrl.pathname === "/waitlist") {
    const url = request.nextUrl.clone();
    url.pathname = "/signup";
    return NextResponse.redirect(url);
  }

  // Keep the request's headers as they arrived. setAll() below rewrites the
  // request cookies, and when a refresh fails supabase-js "removes" the session
  // by blanking them. On a temporary failure we want to hand the request on
  // with its original cookies instead, so the user stays signed in.
  const originalHeaders = new Headers(request.headers);
  const passThroughUnchanged = () =>
    NextResponse.next({ request: { headers: originalHeaders } });

  let supabaseResponse = NextResponse.next({ request });

  const supabase = createServerClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          );
          supabaseResponse = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          );
        },
      },
    }
  );

  const protectedRoutes = ["/collection", "/lists", "/dig", "/onboarding", "/settings", "/admin", "/library", "/digital"];
  const isProtected = protectedRoutes.some((route) =>
    request.nextUrl.pathname.startsWith(route)
  );

  // The one session check (and, if the access token has expired, the one
  // token refresh) for this request. Route handlers and server components
  // that call getUser() afterwards read the refreshed cookies from the
  // request, so they don't refresh again.
  let outcome: AuthOutcome;
  try {
    outcome = await Promise.race<AuthOutcome>([
      supabase.auth.getUser().then(({ data, error }): AuthOutcome => {
        if (error && isBackoffError(error)) return { kind: "backoff", error };
        return { kind: "ok", user: data.user };
      }),
      new Promise<AuthOutcome>(resolve =>
        setTimeout(() => resolve({ kind: "timeout" }), AUTH_TIMEOUT_MS)
      ),
    ]);
  } catch (err: unknown) {
    const is504 = err != null && typeof err === "object" && "status" in err && (err as { status: unknown }).status === 504;
    if (is504) {
      const url = request.nextUrl.clone();
      url.pathname = "/down";
      return NextResponse.redirect(url);
    }
    return passThroughUnchanged();
  }

  if (outcome.kind === "backoff") {
    // Stop here. Don't forward the cookie changes supabase-js made while
    // failing (it blanks the session cookies, which would sign the user out
    // and make the next request start over), and don't let an API route run
    // its own getUser(), which would try the same refresh a second time.
    console.warn(
      `[middleware] auth refresh backed off (${outcome.error.status ?? "?"} ${outcome.error.code ?? outcome.error.name}) on ${request.nextUrl.pathname}`
    );
    if (isApiRequest(request)) {
      const status = outcome.error.status ?? 0;
      const rateLimited =
        status === 429 || status === 409 ||
        outcome.error.code === "over_request_rate_limit" || outcome.error.code === "conflict";
      return NextResponse.json(
        { error: rateLimited ? "Too many sign-in refreshes, try again shortly" : "Sign-in service unavailable, try again shortly" },
        {
          status: rateLimited ? 429 : 503,
          headers: { "Retry-After": String(rateLimited ? RATE_LIMIT_RETRY_AFTER_SECONDS : 5) },
        }
      );
    }
    return passThroughUnchanged();
  }

  if (outcome.kind === "timeout") {
    if (isApiRequest(request)) {
      // Same reasoning as above: the route would only start a second refresh.
      return NextResponse.json(
        { error: "Sign-in check timed out, try again shortly" },
        { status: 503, headers: { "Retry-After": "5" } }
      );
    }
    if (isProtected) {
      const url = request.nextUrl.clone();
      url.pathname = "/down";
      return NextResponse.redirect(url);
    }
    return passThroughUnchanged();
  }

  const { user } = outcome;

  if (!user && isProtected) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    return NextResponse.redirect(url);
  }

  if (user) {
    // Cap the ping at 2 s so a slow DB write doesn't delay the response.
    await Promise.race([
      pingLastActive(supabase, request, supabaseResponse, user.id),
      new Promise<void>(resolve => setTimeout(resolve, 2000)),
    ]);
  }

  return supabaseResponse;
}

const ACTIVITY_COOKIE = "rk_last_active_ping";
const ACTIVITY_INTERVAL_SECONDS = 15 * 60;
const ACTIVITY_RETRY_SECONDS = 60;

// Bumps profiles.last_active_at, throttled via a cookie so it's at most one
// DB write per ~15 minutes per browser session rather than on every request.
async function pingLastActive(
  supabase: ReturnType<typeof createServerClient<Database>>,
  request: NextRequest,
  response: NextResponse,
  userId: string
) {
  const lastPing = request.cookies.get(ACTIVITY_COOKIE)?.value;
  const isStale = !lastPing || Date.now() - Number(lastPing) > ACTIVITY_INTERVAL_SECONDS * 1000;
  if (!isStale) return;

  // Set the throttle cookie before the write. The caller stops waiting after
  // 2 s, and a cookie set after that point never reaches the browser, so a
  // slow write used to mean another write on every single request.
  const setPingCookie = (maxAge: number) =>
    response.cookies.set(ACTIVITY_COOKIE, String(Date.now() - (ACTIVITY_INTERVAL_SECONDS - maxAge) * 1000), {
      maxAge,
      httpOnly: true,
      sameSite: "lax",
      path: "/",
    });
  setPingCookie(ACTIVITY_INTERVAL_SECONDS);

  const { error } = await supabase.from("profiles").update({ last_active_at: new Date().toISOString() }).eq("id", userId);
  if (error) {
    // Retry soon rather than going quiet for the full interval on a
    // permission/DB error, but not on the very next request.
    console.error("[middleware] last_active_at update failed:", error.message);
    setPingCookie(ACTIVITY_RETRY_SECONDS);
  }
}
