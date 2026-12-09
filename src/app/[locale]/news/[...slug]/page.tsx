import type { Metadata } from "next";
import Image from "next/image";
import { cache } from "react";
import { User } from "lucide-react";
import { scrapeArticle, getArticleContentFromDB, getArticleByUrl, getArticleEngagement, isArticleStored } from "@/lib/news";
import { fetchOgMeta } from "@/lib/news/enrichers/og-meta";
import { getCachedNewsFeed } from "@/lib/news/cached-feed";
import { getHreflangAlternates } from "@/lib/seo";
import { buildLocalizedBreadcrumbJsonLd } from "@/lib/seo-breadcrumbs";
import { JsonLd } from "@/components/seo/json-ld";
import { getCachedFixtures } from "@/lib/football/cached-fixtures";
import { LocalPublishedTime } from "@/components/ui/local-time";
import type { NewsArticle } from "@/lib/news/types";
import type { Fixture } from "@/lib/types/football";
import {
  decodeArticleSlug,
  encodeArticleSlug,
  isKnownNewsSourceUrl,
  SOURCE_CONFIG,
  type NewsSource,
} from "@/lib/news-config";
import { detectSource as detectArticleSource, isLinkOutOnlyUrl, VI_SOURCES } from "@/lib/news/source-detect";
import { notFound } from "next/navigation";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { Link } from "@/i18n/navigation";
import { BRAND } from "@/lib/brand";
import "@/components/news/article-reader.css";
import { ReadTracker } from "@/components/news/read-tracker";
import { ArticleSidebar } from "@/components/news/article-sidebar";
import { ArticleNextMatch } from "@/components/news/article-end-sections";
import { ArticleActions } from "@/components/news/article-actions";
import { ArticleTitle } from "@/components/news/article-header";
import { ArticleExcerpt, NewsBackLink, OriginalLinkButton, SourceBadge } from "@/components/news/article-parts";
import { ArticleHtmlBody } from "@/components/news/article-html-body";
import { ArticleLinkOut } from "@/components/news/article-linkout";
import { RelatedArticles } from "@/components/news/related-articles";
import { TranslatableExcerpt } from "@/components/news/translatable-excerpt";
import { CommentSection } from "@/components/news/comment-section";
import { PresetConnectedGrid, SectionSubNav } from "@/components/ui/hub-links";
import { assessReadability, cleanSnippet, cleanTitle, dropHeroDuplicate, filterJunk, imageKey, isEmbeddableImageUrl, pickTitle } from "@/components/news/news-text";

// 6 hours. The excerpt itself never changes, and revalidateTag refreshes the
// engagement data cache behind it; a 6-hour cap limits how long a signed-out
// reader can see an older counter while cutting ISR re-renders 6x across all
// article URLs (signed-in readers fetch live engagement on the client).
export const revalidate = 21600;

// The page scrapes the source with a no-store fetch (so the scraped HTML stays out of
// the R2 incremental cache). Without force-static, Next turns that fetch into "this
// page is dynamic" at runtime, which an ISR page answers with a 500 (28/10/2026).
// Nothing here reads cookies or headers, so forcing static changes no output.
export const dynamic = "force-static";

// Empty list = nothing prerendered at build, each path is rendered on first
// request and then cached for `revalidate` (without it the route renders per request).
export async function generateStaticParams() {
  return [];
}

/**
 * Scrape only articles the sync still keeps. The DB holds 14 days of news;
 * crawlers keep requesting older slugs from old sitemaps and external links,
 * and each one cost a full fetch + parse of the publisher's page (~450 ms CPU)
 * for a page nobody can read through the feed any more — 15% of the Worker's
 * CPU in a 30-minute sample (30/10/2026). Those slugs get the link-out page,
 * which the page already shows whenever a scrape fails.
 *
 * Only a DB that answers "not here" skips the scrape. When the DB cannot answer,
 * scrape as before: a reader must not lose the article to a database outage.
 */
async function scrapeIfStored(url: string) {
  return (await isArticleStored(url)) === false ? null : scrapeArticle(url);
}

/**
 * Headline, summary and picture for an article the DB no longer holds, read
 * from the publisher's <head> only (fetchOgMeta stops at </head>, ~50 KB, no
 * DOM parse). Without it an expired slug showed "Couldn't open this story" with
 * no title at all. Cheap enough for a page cached for an hour.
 */
const getPublisherOg = cache((url: string) => fetchOgMeta(url, 5000));

const getExpiredArticleMeta = cache(async (url: string) => {
  const og = await getPublisherOg(url);
  const title = cleanTitle(og.title);
  if (!title) return null;
  return {
    title,
    lead: cleanSnippet(og.description, og.title) ?? undefined,
    heroImage: isEmbeddableImageUrl(og.image) ? og.image : undefined,
  };
});

/**
 * A slug that names no article at all: the DB answered "never had it" (not "could
 * not answer") AND the publisher's own server says the page does not exist.
 * Such URLs used to get the link-out page with status 200 after a 2-3 s render,
 * so any made-up slug a crawler tried was a full Worker render (09/12/2026).
 * A DB outage, a slow or blocking publisher, or an expired story whose page still
 * exists keeps the link-out page: a reader must never lose a real article.
 */
const isMadeUpArticle = cache(async (url: string): Promise<boolean> => {
  if ((await isArticleStored(url)) !== false) return false;
  if (await getArticleByUrl(url)) return false;
  const { status } = await getPublisherOg(url);
  return status === 404 || status === 410;
});

/** The instant, if it parses. The wall-clock rendering belongs to the client. */
function publishedInstant(dateStr: string): string | null {
  const date = new Date(dateStr);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

// Improved keyword-based related articles with stopwords + diversity
const STOP_WORDS = new Set([
  "liverpool", "city", "club", "says", "news", "will", "that",
  "this", "from", "have", "been", "with", "they", "their", "about",
  "after", "could", "would", "make", "made", "premier", "league",
]);

function getRelatedArticles(
  currentUrl: string,
  currentTitle: string,
  all: NewsArticle[],
  currentSource?: string,
  count = 4,
  avoidImage?: string,
) {
  // Filter by same language: Vietnamese articles → only Vietnamese related, English → only English
  const isCurrentVi = currentSource ? VI_SOURCES.has(currentSource) : false;
  const sameLangArticles = all.filter((a) => {
    const artSource = detectArticleSource(a.link).id;
    return VI_SOURCES.has(artSource) === isCurrentVi;
  });

  const currentWords = new Set(
    currentTitle.toLowerCase().split(/\s+/)
      .filter((w) => w.length > 3 && !STOP_WORDS.has(w)),
  );
  return sameLangArticles
    .filter((a) => a.link !== currentUrl)
    // A card showing the same picture as this article is the same story syndicated elsewhere.
    .filter((a) => !avoidImage || imageKey(a.thumbnail ?? a.heroImage) !== avoidImage)
    .map((a) => {
      const words = a.title.toLowerCase().split(/\s+/)
        .filter((w) => w.length > 3 && !STOP_WORDS.has(w));
      const overlap = words.filter((w) => currentWords.has(w)).length;
      // Promote source diversity
      const sourcePenalty = a.source === currentSource ? -0.3 : 0;
      return { article: a, score: overlap + sourcePenalty };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, count)
    .map((r) => r.article);
}

type Params = Promise<{ slug: string[]; locale: string }>;

export async function generateMetadata({
  params,
}: {
  params: Params;
}): Promise<Metadata> {
  const { slug, locale } = await params;
  const url = decodeArticleSlug(slug);
  const t = await getTranslations({ locale, namespace: "News.article" });
  // Unresolvable article pages still answer 200 (the status is sent before the
  // page body streams), so keep them out of the index explicitly.
  if (!url || !isKnownNewsSourceUrl(url)) return { title: t("contentUnavailable"), robots: { index: false } };

  const content = await getArticleContentFromDB(url) ?? await scrapeIfStored(url);
  if (!content && (await isMadeUpArticle(url))) notFound();
  if (!content) {
    // Source blocked us, or the row expired: the page shows a headline with a "read original" link.
    const listing = await getArticleByUrl(url);
    const title = listing ? cleanTitle(listing.title) : (await getExpiredArticleMeta(url))?.title;
    return { title: title || t("contentUnavailable"), robots: { index: false } };
  }

  const listing = await getArticleByUrl(url);
  const title = pickTitle(content.title, listing?.title, detectArticleSource(url).name);
  const description = content.description || content.paragraphs[0]?.slice(0, 160) || "";
  const images = content.heroImage ? [{ url: content.heroImage, width: 1200, height: 630 }] : [];

  const articlePath = `/news/${slug.join("/")}`;
  return {
    title,
    description,
    // Excerpt-only mirror of another publisher's story: readers can open it,
    // but it must not compete with the original in search (thin/scraped content).
    robots: { index: false, follow: true },
    alternates: getHreflangAlternates(articlePath, locale),
    openGraph: {
      type: "article",
      title,
      description,
      images,
      ...(content.publishedAt && { publishedTime: content.publishedAt }),
      ...(content.author && { authors: [content.author] }),
      siteName: BRAND.name,
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      ...(content.heroImage && { images: [content.heroImage] }),
    },
  };
}

export default async function ArticlePage({
  params,
}: {
  params: Params;
}) {
  const { slug, locale } = await params;
  setRequestLocale(locale);
  const uiLocale = locale === "vi" ? "vi" : "en";
  const url = decodeArticleSlug(slug);
  // Legacy base64 slugs decode to any URL; only news sources are articles.
  if (!url || !isKnownNewsSourceUrl(url)) notFound();

  const dbContent = await getArticleContentFromDB(url);
  const [content, allArticles, fixtures, engagement, t, tNews, tHub] = await Promise.all([
    dbContent ? Promise.resolve(dbContent) : scrapeIfStored(url),
    // Shared across every article page instead of a 100-row query per render.
    getCachedNewsFeed(100),
    // Only used to name the next match. Shared, or every article page spends its
    // own Football-Data request (10/min on the free tier).
    getCachedFixtures(),
    // One shared snapshot covers every article, so this is ~2 queries per TTL
    // for the whole site rather than two per page view. See lib/news/engagement.
    getArticleEngagement(url),
    getTranslations("News.article"),
    getTranslations("News"),
    getTranslations("Hub"),
  ]);

  const editorialFooter = (
    <div className="mt-12 space-y-6">
      <nav aria-label={tHub("subNavLabel")} className="flex flex-wrap items-center gap-2 border-t border-[var(--line)] pt-6">
        {(
          [
            { href: "/news", label: tHub("nav.news") },
            { href: "/news/digest", label: tHub("nav.digest") },
            { href: "/analysis", label: tHub("nav.analysis") },
          ] as const
        ).map((item) => (
          <Link
            key={item.href}
            href={item.href}
            className="inline-flex min-h-10 items-center border border-[var(--line-strong)] px-3.5 font-barlow text-xs font-semibold uppercase tracking-[0.1em] text-white transition-colors hover:border-lfc-gold/60 hover:text-lfc-gold"
          >
            {item.label}
          </Link>
        ))}
      </nav>
      <PresetConnectedGrid preset="fromNews" />
    </div>
  );

  const nextMatch: Fixture | null =
    [...fixtures]
      .filter((f) => f.fixture.status.short === "NS")
      .sort((a, b) => new Date(a.fixture.date).getTime() - new Date(b.fixture.date).getTime())[0] ?? null;

  // isKnownNewsSourceUrl above and detectSource share one host table, so this is never "unknown".
  const source = detectArticleSource(url).id as NewsSource;
  const sourceCfg = SOURCE_CONFIG[source];
  // The newest-100 list misses older articles; look the single row up so a blocked
  // source still shows its real headline, summary and picture.
  const listed = allArticles.find((a) => a.link === url) ?? (await getArticleByUrl(url)) ?? undefined;
  // The table label wins: older stored rows carry the raw host ("www.espn.com") as sourceName.
  const sourceName = sourceCfg?.label || content?.sourceName || "";

  // Nothing extracted: still give the reader the headline we have and a way to the source.
  if (!content && !listed && (await isMadeUpArticle(url))) notFound();
  if (!content) {
    const expired = listed ? null : await getExpiredArticleMeta(url);
    return (
      <div className="min-h-screen pt-[var(--header-h)]">
        <SectionSubNav group="editorial" current="news" />
        <div className="[&>div]:min-h-0 [&>div>div]:pt-6 sm:[&>div>div]:pt-8">
          <ArticleLinkOut
            url={url}
            title={listed ? cleanTitle(listed.title) : expired?.title}
            lead={listed ? cleanSnippet(listed.contentSnippet, listed.title) ?? undefined : expired?.lead}
            heroImage={listed?.thumbnail ?? listed?.heroImage ?? expired?.heroImage}
            sourceName={sourceName}
            related={getRelatedArticles(url, listed?.title ?? expired?.title ?? "", allArticles, source)}
          />
        </div>
        <div className="page-container pb-16">
          {editorialFooter}
        </div>
      </div>
    );
  }

  const title = pickTitle(content.title, listed?.title, sourceCfg?.label);
  const description = content.description ? cleanSnippet(content.description) ?? undefined : undefined;
  const paragraphs = filterJunk(content.paragraphs);
  const hasVideo = !!content.videoUrl || !!content.htmlContent?.includes("article-video-player");
  const readability = isLinkOutOnlyUrl(url)
    ? "linkout"
    : assessReadability({
        paragraphs,
        hasVideo,
        imageCount: content.images.length,
        flaggedThin: content.isThinContent,
      });

  if (readability === "linkout") {
    return (
      <div className="min-h-screen pt-[var(--header-h)]">
        <SectionSubNav group="editorial" current="news" />
        <div className="[&>div]:min-h-0 [&>div>div]:pt-6 sm:[&>div>div]:pt-8">
          <ArticleLinkOut
            url={url}
            title={title || undefined}
            lead={description ?? (paragraphs[0] || undefined)}
            heroImage={content.heroImage ?? listed?.thumbnail}
            sourceName={sourceName}
            related={getRelatedArticles(url, title, allArticles, source, 4, imageKey(content.heroImage))}
          />
        </div>
        <div className="page-container pb-16">
          {editorialFooter}
        </div>
      </div>
    );
  }

  const isEnglishArticle = !VI_SOURCES.has(source);
  // One short list of four headlines, no pictures.
  const related = getRelatedArticles(url, title, allArticles, source, 4, imageKey(content.heroImage));
  // Older stored extractions have no date of their own; the feed row usually does.
  const shownAt = content.publishedAt || listed?.pubDate;
  const published = shownAt ? publishedInstant(shownAt) : null;
  const articleSlugUrl = `/news/${encodeArticleSlug(url)}`;
  const canonicalPath = `/news/${slug.join("/")}`;
  const heroImage = isEmbeddableImageUrl(content.heroImage) ? content.heroImage : undefined;
  const cleanedHtml = content.htmlContent
    ? dropHeroDuplicate(content.htmlContent, heroImage)
    : undefined;
  // Only ever render (or hand to translation) the same short excerpt a Google
  // News preview would show: a full reproduction of someone else's article is
  // itself an unlicensed derivative work, on top of reproducing the original text.
  // A page with (almost) no body text, such as a lone photo credit, falls back to
  // its description, capped the same way.
  const bodyChars = paragraphs.reduce((n, p) => n + p.length, 0);
  // Full text, by the owner's decision (Oct 2026), reversing the excerpt-only
  // stance of f17f100. `htmlContent` keeps the publisher's own structure —
  // sub-headings, lists, embedded video — and the paragraph array is the
  // fallback for articles the extractor could only read as plain text.
  const body = bodyChars >= 120 ? paragraphs : description ? [description] : [];
  const byline = content.author && !/^https?:/i.test(content.author) ? content.author : null;
  const ctaHint = readability === "thin" ? t("thinContentMsg") : undefined;

  return (
    <article className="min-h-screen pt-[var(--header-h)]">
      <ReadTracker articleUrl={url} />
      {/* Breadcrumb only. This page is another publisher's story shown as an
          excerpt; NewsArticle markup here named this site as its publisher,
          which is the one claim the excerpt-only stance exists to avoid. */}
      <JsonLd data={await buildLocalizedBreadcrumbJsonLd(locale, [
        { name: tNews("title"), path: "/news" },
        { name: title, path: canonicalPath },
      ])} />

      <SectionSubNav group="editorial" current="news" />

      <div className="page-container pb-16 pt-6 sm:pt-8">
        <NewsBackLink label={t("backToNews")} />

        <div className="lg:mt-2 lg:grid lg:grid-cols-[minmax(0,1fr)_300px] lg:gap-12">
          <div className="min-w-0">
            <header className="reveal">
              <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-stadium-muted">
                <SourceBadge name={sourceName} />
                {published && (
                  <time dateTime={published}>
                    <LocalPublishedTime iso={published} locale={uiLocale} zoneLabel={t("viewerTime")} />
                  </time>
                )}
                {byline && (
                  <span className="inline-flex items-center gap-1.5">
                    <User className="size-3.5" aria-hidden />
                    {byline}
                  </span>
                )}
              </div>
              <ArticleTitle title={title} />
            </header>

            {/* Above the body, not below it: the page reproduces the publisher's
                article in full, so whose work it is belongs before the first
                line of it rather than after the last. */}
            <p className="mt-5 max-w-[42rem] border-l-2 border-brand pl-3 text-sm leading-relaxed text-stadium-muted">
              {t.rich("sourcedFrom", {
                sourceName,
                source: (chunks) => (
                  <a href={url} target="_blank" rel="noopener noreferrer" className="tap-target font-semibold text-brand underline underline-offset-2 hover:text-white">
                    {chunks}
                  </a>
                ),
              })}
            </p>

            {/* The publisher's own markup when we have it: it carries the
                sub-headings, lists and video the paragraph array flattens away.
                English articles wrap it in TranslatableExcerpt so Vietnamese
                readers can toggle an on-demand translation of the full body. */}
            {(cleanedHtml || body.length > 0) && (
              <div className="mt-5 max-w-[42rem]">
                {isEnglishArticle ? (
                  <TranslatableExcerpt
                    articleUrl={url}
                    paragraphs={body}
                    htmlContent={cleanedHtml}
                    label={t("excerptLabel")}
                  />
                ) : cleanedHtml ? (
                  <div id="article-body">
                    <ArticleHtmlBody html={cleanedHtml} />
                  </div>
                ) : (
                  <section>
                    <div id="article-body">
                      <ArticleExcerpt paragraphs={body} />
                    </div>
                  </section>
                )}
              </div>
            )}

            <div className="mt-5 max-w-[42rem]">
              <OriginalLinkButton url={url} label={t("readOriginalOn", { source: sourceName })} hint={ctaHint} />
            </div>

            {/* After the excerpt and the button on purpose: the picture must not push them below the fold. */}
            {heroImage && (
              <div className="relative -mx-4 mt-8 aspect-[2/1] bg-[var(--surface-3)] sm:mx-0 sm:aspect-video">
                <Image
                  src={heroImage}
                  alt=""
                  fill
                  sizes="(max-width: 1024px) 100vw, 720px"
                  unoptimized
                  referrerPolicy="no-referrer"
                  className="object-cover"
                />
              </div>
            )}

            <div className="mt-8 max-w-xl">
              <ArticleActions
                articleUrl={url}
                articleTitle={title}
                articleSlugUrl={articleSlugUrl}
                initialLikeCount={engagement.likes}
                articleMeta={{
                  snippet: content.description,
                  thumbnail: content.heroImage,
                  source,
                  language: isEnglishArticle ? "en" : "vi",
                  publishedAt: content.publishedAt,
                }}
              />
            </div>

            <RelatedArticles articles={related} />
            <CommentSection articleUrl={url} initialCommentCount={engagement.comments} />
          </div>

          <aside className="hidden lg:block">
            <ArticleSidebar sourceName={sourceName} sourceUrl={content.sourceUrl || url} nextMatch={nextMatch} />
          </aside>
        </div>

        {nextMatch && <ArticleNextMatch fixture={nextMatch} className="mt-12 lg:hidden" />}
        {editorialFooter}
      </div>
    </article>
  );
}
