import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// The locale middleware is not under test here; a probe must never reach it.
const intl = vi.hoisted(() => vi.fn(() => new Response(null, { status: 200 })));
vi.mock("next-intl/middleware", () => ({ default: () => intl }));

import { proxy } from "@/proxy";

const call = (path: string) => proxy(new NextRequest(new URL(path, "https://anfielddaily.com")));

describe("proxy answers CMS scanner probes with a bare 404", () => {
  it.each(["/wp", "/wordpress", "/wp/", "/cms", "/blog", "/site", "/press", "/xmlrpc.php", "/wp-login.php", "/index.php", "/news/?rest_route=/"])(
    "%s",
    async (path) => {
      intl.mockClear();
      const res = await call(path);
      expect(res.status).toBe(404);
      expect(intl).not.toHaveBeenCalled();
    },
  );

  it.each(["/", "/news", "/vi/news", "/news/bbc/sport/football/articles/abc", "/players", "/season", "/press-kit-not-a-route"])(
    "lets %s through to the site",
    async (path) => {
      intl.mockClear();
      await call(path);
      expect(intl).toHaveBeenCalledOnce();
    },
  );
});

const callAs = (path: string, ua: string) =>
  proxy(new NextRequest(new URL(path, "https://anfielddaily.com"), { headers: { "user-agent": ua } }));

describe("proxy turns away Meta's crawlers before any render", () => {
  it.each([
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36 (compatible; meta-webindexer/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler))",
    "meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
  ])("%s", async (ua) => {
    intl.mockClear();
    const res = await callAs("/fixtures?_rsc=abc", ua);
    expect(res.status).toBe(403);
    expect(intl).not.toHaveBeenCalled();
  });

  it("still serves facebookexternalhit (link previews when a URL is shared)", async () => {
    intl.mockClear();
    await callAs("/news", "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)");
    expect(intl).toHaveBeenCalledOnce();
  });
});

describe("proxy answers article URLs ending in null/undefined with a bare 404", () => {
  it.each([
    "/news/echo/sport/football/match-reports/null",
    "/en/news/echo/sport/football/match-reports/null",
    "/vi/news/anfield-watch/liverpool-fc/news/undefined",
  ])("%s", async (path) => {
    intl.mockClear();
    const res = await call(path);
    expect(res.status).toBe(404);
    expect(intl).not.toHaveBeenCalled();
  });

  it.each(["/news/echo/sport/football/match-reports/null-and-void-win", "/news/null-island/story"])(
    "lets %s through",
    async (path) => {
      intl.mockClear();
      await call(path);
      expect(intl).toHaveBeenCalledOnce();
    },
  );
});
