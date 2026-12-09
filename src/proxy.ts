import { type NextRequest, NextResponse } from "next/server";
import createIntlMiddleware from "next-intl/middleware";
import { createServerClient } from "@supabase/ssr";
import { createSupabaseFetch } from "@/lib/supabase-fetch-with-timeout";
import { routing, splitLocalePrefix } from "@/i18n/routing";

const handleI18nRouting = createIntlMiddleware(routing);

// Routes that require authentication (matched without the /en prefix)
const PROTECTED_ROUTES = ["/profile"];
const NOINDEX_PREFIXES = ["/auth", "/profile"];

function addNoIndex(response: NextResponse): NextResponse {
  response.headers.set("X-Robots-Tag", "noindex, nofollow");
  return response;
}

// Paths scanners probe for WordPress and other CMSs. None exists here, and each
// probe rendered the full localized 404 page (300-1000 ms of Worker CPU): about
// 20% of the Worker's CPU in a 25-minute sample (30/10/2026), one IP sweeping
// /wp, /wordpress, /cms, /blog, /site, /press, each also with ?rest_route=.
const SCANNER_PROBE = /^\/(?:wp|wordpress|cms|blog|site|press)(?:\/|$)|\.php$|^\/xmlrpc|^\/wp-/;

// Meta's crawlers (owner's call, 09/12/2026). meta-webindexer renders each page
// in a full browser and fetches the `?_rsc=` prefetch payload of every nav link
// it sees: one visit to an article was 12 Worker renders (~600 ms CPU) in a
// sample, on a site whose Worker CPU was then on par with sites with 8× its
// readers. meta-externalagent (AI training) is also disallowed in robots.txt.
// facebookexternalhit is NOT listed: it builds the preview when a link is
// shared on Facebook/Messenger, and must keep reading the og: tags.
const META_CRAWLER = /meta-webindexer|meta-externalagent/i;

// An article slug ending in the literal "null"/"undefined": a URL some client
// built from a missing value (meta-webindexer requested .../match-reports/null
// as an image). The article route streams, so its notFound() still answered
// 200 after a 2-3 s render plus a fetch of the publisher's page.
const NULLISH_ARTICLE_SLUG = /^(?:\/(?:en|vi))?\/news\/.+\/(?:null|undefined)\/?$/;

function matchesRouteSegment(path: string, prefixes: readonly string[]): boolean {
  return prefixes.some((r) => path === r || path.startsWith(`${r}/`));
}

export async function proxy(request: NextRequest) {
  if (SCANNER_PROBE.test(request.nextUrl.pathname) || request.nextUrl.searchParams.has("rest_route")) {
    return new NextResponse(null, { status: 404 });
  }
  if (META_CRAWLER.test(request.headers.get("user-agent") ?? "")) {
    return new NextResponse(null, { status: 403 });
  }
  if (NULLISH_ARTICLE_SLUG.test(request.nextUrl.pathname)) {
    return new NextResponse(null, { status: 404 });
  }

  // Rewrites /x → /vi/x (or redirects to /en/x when the NEXT_LOCALE cookie or
  // Accept-Language asks for English) so pages can be prerendered per locale.
  const response = handleI18nRouting(request);
  const { path, prefix } = splitLocalePrefix(request.nextUrl.pathname);

  if (matchesRouteSegment(path, PROTECTED_ROUTES)) {
    const supabase = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        // Bounded fetch: this runs on every request to a protected route, so an
        // unreachable auth service must fail fast instead of hanging the edge.
        global: { fetch: createSupabaseFetch() },
        // No postgrest backoff retries: during an outage they add 7s per query.
        db: { retry: false },
        cookies: {
          getAll() {
            return request.cookies.getAll();
          },
          setAll(cookiesToSet) {
            cookiesToSet.forEach(({ name, value, options }) => {
              request.cookies.set(name, value);
              response.cookies.set(name, value, options);
            });
          },
        },
      }
    );

    // Treat an unreachable auth service as "not signed in": redirecting to the
    // login page is a worse outcome than a 500, but far better than a hang.
    const user = await supabase.auth
      .getUser()
      .then(({ data }) => data.user)
      .catch(() => null);

    if (!user) {
      const loginUrl = new URL(`${prefix}/auth/login`, request.url);
      loginUrl.searchParams.set("redirect", `${request.nextUrl.pathname}${request.nextUrl.search}`);
      const redirectResponse = NextResponse.redirect(loginUrl);
      // Preserve any cookie mutations (e.g. cleared expired session tokens) so
      // clients do not retain broken auth cookies across redirects.
      for (const c of response.cookies.getAll()) {
        redirectResponse.cookies.set(c);
      }
      return addNoIndex(redirectResponse);
    }
  }

  if (matchesRouteSegment(path, NOINDEX_PREFIXES)) addNoIndex(response);
  return response;
}

export const config = {
  // Every page needs the locale rewrite. Skipped: API routes, the OAuth callback
  // (not localized), Next/Vercel internals, the root OG image route, the Google
  // site-verification file, and real static-asset extensions (robots.txt,
  // sitemap.xml, images, manifest).
  //
  // This used to exclude "any path with a dot" (`.*\..*`), which also matched
  // scraped Vietnamese news URLs — many keep their source's literal `.html`
  // suffix (e.g. bongda24h.com.vn, 24h.com.vn) via encodeArticleSlug(). Those
  // never got rewritten to /vi/news/... and 404'd. Matching a known extension
  // list instead of "contains a dot" fixes that.
  matcher: [
    "/((?!api|auth/callback|_next|_vercel|opengraph-image|google583c5c945cf216b2\\.html|.*\\.(?:ico|png|jpe?g|gif|svg|webp|avif|css|js|json|xml|txt|docx|webmanifest|woff2?|ttf|map)$).*)",
  ],
};
