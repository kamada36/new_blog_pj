import "server-only";
import { cache } from "react";
import { prisma } from "@/lib/prisma";
import { jstParts, startOfJstDay, startOfJstMonth, startOfJstWeek } from "@/lib/jst";

const PAGE_SIZE = 12;

// 関数化せずモジュール定数のままだと new Date() がサーバー起動時に1回だけ
// 評価され固定されてしまい、以後公開した記事が一覧に出てこなくなるため関数にする。
function publishedWhere() {
  return {
    status: "published",
    publishedAt: { lte: new Date() },
  } as const;
}

const cardSelect = {
  id: true,
  title: true,
  slug: true,
  excerpt: true,
  coverImageUrl: true,
  publishedAt: true,
  updatedAt: true,
  category: { select: { id: true, name: true, slug: true } },
} as const;

// Header/Footer/Sidebar(デスクトップ)/Sidebar(モバイルドロワー)など、
// 同一リクエスト内で複数箇所から呼ばれるため、リクエスト単位でメモ化する。
export const getSiteSetting = cache(async function getSiteSetting() {
  const setting = await prisma.siteSetting.findFirst();
  return (
    setting ?? {
      id: "singleton",
      siteName: "レジリエンサーCafe",
      tagline: "YOUR RESILIENCE MATTERS!",
      footerCopyright: "Resilient-cer Cafe",
      headerLogoUrl: null,
      faviconUrl: null,
      sponsorSidebarEmbed: "",
      sponsorSidebarCompactEmbed: "",
      sponsorFooterEmbed: "",
      heroBackgroundUrl: null,
      heroBackgroundMobileUrl: null,
      heroCharacterResilientUrl: null,
      heroCharacterAikoUrl: null,
      residentName: "アイコ",
      residentBio:
        "プログラミングを勉強中でエンジニアへの転職に憧れている。日々このサイト内でレジサンからITに関する様々な事を学んでいる。",
      residentAvatarUrl: null,
    }
  );
});

export const getPrimaryAuthor = cache(async function getPrimaryAuthor() {
  return prisma.user.findFirst({ orderBy: { createdAt: "asc" } });
});

export const getCategories = cache(async function getCategories() {
  return prisma.category.findMany({ orderBy: [{ order: "asc" }, { createdAt: "asc" }, { id: "asc" }] });
});

// 記事本文中の [sc name="xxx"] ショートコード展開に使う、キャラクター吹き出しプリセット一覧。
export const getShortcodes = cache(async function getShortcodes() {
  return prisma.shortcode.findMany({ orderBy: { createdAt: "asc" } });
});

export async function getCategoryBySlug(slug: string) {
  return prisma.category.findUnique({ where: { slug } });
}

export async function getTagBySlug(slug: string) {
  return prisma.tag.findUnique({ where: { slug } });
}

/**
 * 記事の少ないタグのページは、検索エンジンの索引に載せない(noindex)。タグは記事ごとに付けられて数が多く、
 * 記事が1〜2本だけの薄いページが大量に索引されると、サイト全体の評価が下がりうるため。
 * この本数以下の公開記事しか無いタグが対象。ページ自体は残り、リンクもたどれる(follow)。
 */
export const TAG_NOINDEX_MAX_ARTICLES = 2;

/** そのタグが付いた公開記事の数 */
export async function countPublishedArticlesOfTag(tagId: string): Promise<number> {
  return prisma.article.count({ where: { ...publishedWhere(), tags: { some: { id: tagId } } } });
}

export async function getRecentArticles(limit = 4) {
  return prisma.article.findMany({
    where: publishedWhere(),
    orderBy: { publishedAt: "desc" },
    take: limit,
    select: cardSelect,
  });
}

// トップページのカテゴリー別セクション用。カテゴリーごとに問い合わせると、DBが遠い環境(Netlifyの米国リージョン
// とSupabaseのシンガポール)では往復の待ちが積み重なるため、各カテゴリーの最新記事を1回の問い合わせ(JOIN)で取る。
export async function getLatestArticlesByCategory(limit = 4) {
  const categories = await prisma.category.findMany({
    select: {
      id: true,
      articles: {
        where: publishedWhere(),
        orderBy: { publishedAt: "desc" },
        take: limit,
        select: cardSelect,
      },
    },
  });
  return new Map(categories.map((category) => [category.id, category.articles]));
}

export const getPopularArticles = cache(async function getPopularArticles(limit = 5) {
  return prisma.article.findMany({
    where: publishedWhere(),
    orderBy: { viewCount: "desc" },
    take: limit,
    select: cardSelect,
  });
});

export const getArchiveMonths = cache(async function getArchiveMonths() {
  const articles = await prisma.article.findMany({
    where: publishedWhere(),
    select: { publishedAt: true },
  });
  const counts = new Map<string, { year: number; month: number; count: number }>();
  for (const article of articles) {
    if (!article.publishedAt) continue;
    // 月別アーカイブも日本時間の月で数える(アーカイブページの絞り込みと同じ基準)
    const { year, month } = jstParts(article.publishedAt);
    const key = `${year}-${month}`;
    const existing = counts.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(key, { year, month, count: 1 });
    }
  }
  return Array.from(counts.values()).sort((a, b) => (a.year !== b.year ? b.year - a.year : b.month - a.month));
});

export async function getArticlesPage(params: {
  where?: Record<string, unknown>;
  page: number;
}) {
  const page = Math.max(1, params.page);
  const where = { ...publishedWhere(), ...params.where };

  const [items, total] = await Promise.all([
    prisma.article.findMany({
      where,
      orderBy: { publishedAt: "desc" },
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      select: cardSelect,
    }),
    prisma.article.count({ where }),
  ]);

  return {
    items,
    total,
    page,
    pageSize: PAGE_SIZE,
    totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
  };
}

// generateMetadata とページ本体の両方から呼ばれるため、リクエスト単位でメモ化して問い合わせを1回にする。
export const getArticleBySlug = cache(async function getArticleBySlug(slug: string) {
  return prisma.article.findUnique({
    where: { slug },
    include: {
      category: true,
      tags: true,
      author: true,
    },
  });
});

// 同一訪問者(IP+UAのハッシュ)による短時間の再読み込み・再訪問は
// カウントしない。WordPressの主要な閲覧数計測プラグインも同様に
// 「一定期間内は1visitorにつき1カウント」という重複排除を行っている。
const VIEW_DEDUP_WINDOW_MS = 24 * 60 * 60 * 1000; // 24時間

export async function recordArticleView(id: string, visitorHash: string) {
  const since = new Date(Date.now() - VIEW_DEDUP_WINDOW_MS);
  const recentDuplicate = await prisma.articleView.findFirst({
    where: { articleId: id, visitorHash, createdAt: { gte: since } },
    select: { id: true },
  });
  if (recentDuplicate) return;

  await prisma.$transaction([
    // prisma.article.update だと、@updatedAt が自動で現在時刻になり、閲覧されるたびに記事の「更新日」が
    // 動いてしまう(サイトマップの lastmod や構造化データの dateModified にも出る)。
    // 閲覧数の加算は本文の更新ではないため、更新日に触れないSQLで加算する。
    prisma.$executeRaw`UPDATE "Article" SET "viewCount" = "viewCount" + 1 WHERE "id" = ${id}`,
    prisma.articleView.create({ data: { articleId: id, visitorHash } }),
  ]);
}

export type ArticleViewStats = {
  today: number;
  week: number;
  month: number;
  total: number;
};

export async function getArticleViewStatsMap(
  articleIds: string[]
): Promise<Map<string, ArticleViewStats>> {
  const map = new Map<string, ArticleViewStats>();
  if (articleIds.length === 0) return map;

  // 「本日・今週・今月」は日本時間で区切る。サーバー(Netlify)はUTCのため、サーバーの現地時刻で区切ると、
  // 切り替わりが日本時間の9時になってしまう。
  const now = new Date();
  const startOfToday = startOfJstDay(now);
  const startOfWeek = startOfJstWeek(now);
  const startOfMonth = startOfJstMonth(now);

  const [monthViews, articles] = await Promise.all([
    prisma.articleView.findMany({
      where: { articleId: { in: articleIds }, createdAt: { gte: startOfMonth } },
      select: { articleId: true, createdAt: true },
    }),
    prisma.article.findMany({
      where: { id: { in: articleIds } },
      select: { id: true, viewCount: true },
    }),
  ]);

  for (const id of articleIds) {
    map.set(id, { today: 0, week: 0, month: 0, total: 0 });
  }
  for (const view of monthViews) {
    const stats = map.get(view.articleId);
    if (!stats) continue;
    stats.month += 1;
    if (view.createdAt >= startOfWeek) stats.week += 1;
    if (view.createdAt >= startOfToday) stats.today += 1;
  }
  for (const article of articles) {
    const stats = map.get(article.id);
    if (stats) stats.total = article.viewCount;
  }

  return map;
}

export async function getRelatedArticles(article: { id: string; categoryId: string }, limit = 4) {
  return prisma.article.findMany({
    where: {
      ...publishedWhere(),
      categoryId: article.categoryId,
      id: { not: article.id },
    },
    orderBy: { publishedAt: "desc" },
    take: limit,
    select: cardSelect,
  });
}

export async function getAdjacentArticles(article: { id: string; publishedAt: Date | null }) {
  if (!article.publishedAt) return { prev: null, next: null };

  const [prev, next] = await Promise.all([
    prisma.article.findFirst({
      where: {
        status: "published",
        publishedAt: { lt: article.publishedAt },
      },
      orderBy: { publishedAt: "desc" },
      select: cardSelect,
    }),
    prisma.article.findFirst({
      where: {
        status: "published",
        publishedAt: { gt: article.publishedAt, lte: new Date() },
      },
      orderBy: { publishedAt: "asc" },
      select: cardSelect,
    }),
  ]);

  return { prev, next };
}

// getArticleBySlug と同じ理由でリクエスト単位でメモ化する(generateMetadata とページ本体)。
export const getPageBySlug = cache(async function getPageBySlug(slug: string) {
  return prisma.page.findUnique({ where: { slug } });
});

export { PAGE_SIZE };
