import Link from "next/link";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { contentPath } from "@/lib/slug";
import { IG_STATUS_LABELS } from "@/lib/instagram/format";
import { scriptRenderHash } from "@/lib/instagram/hash";
import { resolveRenderOptions, socialsFromProfile, DEFAULT_AI_MODEL } from "@/lib/instagram/options";
import { formatJst, toJstInputValue } from "@/lib/instagram/schedule";
import { parseScript } from "@/lib/instagram/script";
import { getInstagramSettings } from "@/lib/instagram/settings";
import { getInstagramStats, listArticleOptions, listCoverage } from "@/lib/instagram/store";
import { listDraftsNeedingImages, getInstagramWeeklySettings } from "@/lib/instagram/weekly";
import { addDaysToDateKey } from "@/lib/sns/schedule";
import { targetWeekStart, weekdayOf } from "@/lib/sns/weekly";
import { jstDateKey } from "@/lib/viewAnalytics";
import { ConnectionPanel } from "./ConnectionPanel";
import { CoveragePanel } from "./CoveragePanel";
import { GeneratePanel } from "./GeneratePanel";
import { PostCards, type InstagramPostRow } from "./PostCards";
import { SettingsPanel } from "./SettingsPanel";
import { InstagramWeeklyPanel } from "./WeeklyPanel";

// 台本の作成(Server Action)は、AIと画像の処理で時間がかかる。Netlifyの関数は60秒で打ち切られるため、1回の呼び出しで1件だけ作る。
export const maxDuration = 300;

const PER_PAGE = 20;
/** 「記事ごとの作成状況」の1ページの件数 */
const COVERAGE_PER_PAGE = 20;

const FILTERS = {
  draft: { label: "承認待ち", where: { status: "draft" } },
  approved: { label: "投稿待ち", where: { status: { in: ["approved", "publishing"] } } },
  error: { label: "エラー", where: { status: "error" } },
  posted: { label: "投稿済み", where: { status: "posted" } },
  skipped: { label: "スキップ", where: { status: "skipped" } },
  all: { label: "すべて", where: {} },
} as const satisfies Record<string, { label: string; where: Prisma.InstagramPostWhereInput }>;

type FilterKey = keyof typeof FILTERS;

function isFilterKey(value: string): value is FilterKey {
  return value in FILTERS;
}

export default async function AdminInstagramPage({ searchParams }: PageProps<"/admin/instagram">) {
  const params = await searchParams;
  const param = (key: string) => (typeof params[key] === "string" ? (params[key] as string) : "");
  const filter: FilterKey = isFilterKey(param("filter")) ? (param("filter") as FilterKey) : "draft";
  const page = Math.max(1, Number.parseInt(param("page"), 10) || 1);
  // 「記事ごとの作成状況」用の値(検索の語・「未作成あり」だけ・ページ)。下の一覧の filter・page とは別に持つ
  const coverageQuery = param("cq").trim().slice(0, 100);
  const coverageMissingOnly = param("cm") === "1";
  const coveragePage = Math.max(1, Number.parseInt(param("cp"), 10) || 1);

  const where = FILTERS[filter].where as Prisma.InstagramPostWhereInput;
  const orderBy: Prisma.InstagramPostOrderByWithRelationInput[] =
    filter === "approved" ? [{ scheduledAt: "asc" }] : filter === "posted" ? [{ postedAt: "desc" }] : [{ createdAt: "desc" }];

  const [stats, settings, weekly, needImageIds, articleOptions, coverage, profile, total, rows] = await Promise.all([
    getInstagramStats(),
    getInstagramSettings(),
    getInstagramWeeklySettings(),
    listDraftsNeedingImages(),
    listArticleOptions(),
    listCoverage({ q: coverageQuery, missingOnly: coverageMissingOnly, page: coveragePage, perPage: COVERAGE_PER_PAGE }),
    prisma.user.findFirst({ orderBy: { createdAt: "asc" }, select: { snsX: true, snsThreads: true } }),
    prisma.instagramPost.count({ where }),
    prisma.instagramPost.findMany({
      where,
      orderBy,
      skip: (page - 1) * PER_PAGE,
      take: PER_PAGE,
      select: {
        id: true,
        variant: true,
        script: true,
        caption: true,
        status: true,
        slideUrls: true,
        renderHash: true,
        scheduledAt: true,
        postedAt: true,
        permalink: true,
        errorMessage: true,
        attempts: true,
        aiModel: true,
        article: { select: { title: true, slug: true, author: { select: { snsX: true, snsThreads: true } } } },
      },
    }),
  ]);

  // 次の自動作成(日曜の朝)と、その日に作る週
  const todayKey = jstDateKey(new Date());
  const nextSunday = addDaysToDateKey(todayKey, (7 - weekdayOf(todayKey)) % 7);
  const nextStart = targetWeekStart(nextSunday, weekly.weeksAhead);

  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
  const posts: InstagramPostRow[] = rows.map((row) => {
    const script = parseScript(row.script);
    const slideUrls = Array.isArray(row.slideUrls) ? (row.slideUrls as unknown[]).filter((u): u is string => typeof u === "string") : [];
    return {
      id: row.id,
      title: row.article.title,
      articleUrl: `${siteUrl}${contentPath(row.article.slug)}`,
      variant: row.variant,
      status: row.status,
      script,
      caption: row.caption,
      slideUrls,
      /** 台本が変わったのに、画像が描き直されていない */
      stale: !script || slideUrls.length === 0 || row.renderHash !== scriptRenderHash(script, resolveRenderOptions(settings.content, row.article.author)),
      scheduledLabel: row.scheduledAt ? formatJst(row.scheduledAt) : null,
      scheduledInput: row.scheduledAt ? toJstInputValue(row.scheduledAt) : "",
      postedLabel: row.postedAt ? formatJst(row.postedAt) : null,
      permalink: row.permalink,
      errorMessage: row.errorMessage,
      attempts: row.attempts,
      aiModel: row.aiModel,
    };
  });

  const totalPages = Math.max(1, Math.ceil(total / PER_PAGE));
  const href = (next: { filter?: FilterKey; page?: number }) => {
    const search = new URLSearchParams();
    search.set("filter", next.filter ?? filter);
    if (next.page && next.page > 1) search.set("page", String(next.page));
    return `/admin/instagram?${search.toString()}`;
  };

  return (
    <div>
      <h1 className="font-display text-xl font-black">Instagram投稿</h1>
      <p className="mt-2 text-sm text-foreground-muted">
        記事の内容から、レジサンとアイコが解説するスライド(カルーセル投稿)をAIで作ります。内容を確認して承認すると、設定した曜日・時間帯に、サイトが自動でInstagramへ投稿します。
        スライドの画像は、サイトの雰囲気に合わせて自動で描きます。
      </p>

      <dl className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-5">
        {[
          { label: "公開記事", value: stats.publishedArticles },
          { label: "作成済みの記事", value: stats.articlesWithPosts },
          { label: IG_STATUS_LABELS.draft, value: stats.byStatus.draft },
          { label: "投稿待ち", value: stats.byStatus.approved + stats.byStatus.publishing },
          { label: IG_STATUS_LABELS.posted, value: stats.byStatus.posted },
        ].map((stat) => (
          <div key={stat.label} className="rounded-2xl border border-border bg-surface px-4 py-3">
            <dt className="text-xs text-foreground-muted">{stat.label}</dt>
            <dd className="mt-1 text-xl font-bold">{stat.value}</dd>
          </div>
        ))}
      </dl>
      {stats.byStatus.error > 0 && (
        <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600">
          投稿に失敗したものが{stats.byStatus.error}件あります。「エラー」の一覧で内容を確認してください。
        </p>
      )}

      <div className="mt-6 flex flex-col gap-4">
        <ConnectionPanel
          connected={settings.connected}
          username={settings.username}
          tokenExpiresLabel={settings.tokenExpiresAt ? formatJst(settings.tokenExpiresAt) : null}
          weekdays={settings.weekdays}
          frameStart={settings.frame.start}
          frameEnd={settings.frame.end}
        />
        <InstagramWeeklyPanel
          key={`${weekly.enabled}-${weekly.count}-${weekly.weeksAhead}`}
          enabled={weekly.enabled}
          count={weekly.count}
          weeksAhead={weekly.weeksAhead}
          weekdayCount={settings.weekdays.length}
          nextRun={nextSunday}
          nextStart={nextStart}
          nextEnd={addDaysToDateKey(nextStart, 6)}
          needImages={needImageIds.length}
        />
        <SettingsPanel initial={settings.content} profileHandles={socialsFromProfile(profile ?? {})} />
        <GeneratePanel articles={articleOptions} defaultModel={settings.content.aiModel || DEFAULT_AI_MODEL} />
        <CoveragePanel
          result={coverage}
          q={coverageQuery}
          missingOnly={coverageMissingOnly}
          page={coveragePage}
          perPage={COVERAGE_PER_PAGE}
          keep={{ filter, page }}
          modelId={settings.content.aiModel || DEFAULT_AI_MODEL}
        />
      </div>

      <h2 id="posts" className="mt-8 scroll-mt-4 text-sm font-bold">投稿の一覧</h2>
      <nav className="mt-3 flex flex-wrap gap-1.5 text-xs">
        {(Object.keys(FILTERS) as FilterKey[]).map((key) => (
          <Link
            key={key}
            href={href({ filter: key })}
            className={`rounded-full border px-3 py-1 font-semibold ${
              key === filter ? "border-accent bg-accent-soft text-accent-dark" : "border-border hover:border-accent hover:text-accent-dark"
            }`}
          >
            {FILTERS[key].label}
          </Link>
        ))}
      </nav>
      <p className="mt-3 text-xs text-foreground-muted">{total}件</p>

      <PostCards posts={posts} connected={settings.connected} defaultModel={settings.content.aiModel || DEFAULT_AI_MODEL} />

      {totalPages > 1 && (
        <nav className="mt-6 flex items-center justify-center gap-4 text-sm">
          {page > 1 ? (
            <Link href={href({ page: page - 1 })} className="text-accent-dark hover:underline">
              ← 前へ
            </Link>
          ) : (
            <span className="text-foreground-muted">← 前へ</span>
          )}
          <span className="text-foreground-muted">
            {page} / {totalPages}
          </span>
          {page < totalPages ? (
            <Link href={href({ page: page + 1 })} className="text-accent-dark hover:underline">
              次へ →
            </Link>
          ) : (
            <span className="text-foreground-muted">次へ →</span>
          )}
        </nav>
      )}
    </div>
  );
}
