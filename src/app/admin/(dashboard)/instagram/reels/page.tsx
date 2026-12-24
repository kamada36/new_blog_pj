import Link from "next/link";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { IG_STATUS_LABELS, igVariantLabel, isIgStatus } from "@/lib/instagram/format";
import { resolveRenderOptions } from "@/lib/instagram/options";
import { REEL_DELAY_HOURS_MAX, REEL_DELAY_HOURS_MIN } from "@/lib/instagram/reel/autoSchedule";
import { REEL_KINDS, REEL_KIND_LABELS, isReelKind, reelKindOf, type ReelKind } from "@/lib/instagram/reel/kinds";
import { lookFor } from "@/lib/instagram/reel/patterns";
import { expectedReelHash } from "@/lib/instagram/reel/target";
import { expireStaleBuilds } from "@/lib/instagram/reel/store";
import { VIDEO_BUILD_STALE_MS } from "@/lib/instagram/reel/format";
import { formatJst, toJstInputValue } from "@/lib/instagram/schedule";
import { parseScript } from "@/lib/instagram/script";
import { getInstagramSettings } from "@/lib/instagram/settings";
import { listBgmTracks } from "@/lib/instagram/reel/bgm";
import { ReelAutoPanel } from "./ReelAutoPanel";
import { ReelBgmPanel } from "./ReelBgmPanel";
import { CreateReelPanel } from "./CreateReelPanel";
import { ReelCards, type ReelRow } from "./ReelCards";

const PER_PAGE = 20;
/** 「リールを作る」に出す、リールにできる投稿の件数 */
const CANDIDATES = 15;

const FILTERS = {
  draft: { label: "承認待ち", where: { status: "draft" } },
  approved: { label: "投稿待ち", where: { status: { in: ["approved", "publishing"] } } },
  error: { label: "エラー", where: { status: "error" } },
  posted: { label: "投稿済み", where: { status: "posted" } },
  skipped: { label: "スキップ", where: { status: "skipped" } },
  all: { label: "すべて", where: {} },
} as const satisfies Record<string, { label: string; where: Prisma.InstagramReelWhereInput }>;

type FilterKey = keyof typeof FILTERS;

function isFilterKey(value: string): value is FilterKey {
  return value in FILTERS;
}

export default async function AdminInstagramReelsPage({ searchParams }: PageProps<"/admin/instagram/reels">) {
  const params = await searchParams;
  const param = (key: string) => (typeof params[key] === "string" ? (params[key] as string) : "");
  const filter: FilterKey = isFilterKey(param("filter")) ? (param("filter") as FilterKey) : "draft";
  const page = Math.max(1, Number.parseInt(param("page"), 10) || 1);
  const kindFilter: ReelKind | "all" = isReelKind(param("kind")) ? (param("kind") as ReelKind) : "all";
  const where: Prisma.InstagramReelWhereInput = { ...(FILTERS[filter].where as Prisma.InstagramReelWhereInput), ...(kindFilter === "all" ? {} : { kind: kindFilter }) };

  // 作れる投稿: フィードに投稿済みで、ストーリー・リールのどちらかが、まだ無いもの
  const candidateWhere: Prisma.InstagramPostWhereInput = { status: "posted", OR: REEL_KINDS.map((kind) => ({ reels: { none: { kind } } })) };

  // 「作成中」のまま止まっている動画を、失敗として記録してから、一覧を読む
  await expireStaleBuilds(VIDEO_BUILD_STALE_MS);

  const [settings, total, rows, candidates, candidateTotal] = await Promise.all([
    getInstagramSettings(),
    prisma.instagramReel.count({ where }),
    prisma.instagramReel.findMany({
      where,
      orderBy: filter === "approved" ? [{ scheduledAt: "asc" }] : filter === "posted" ? [{ postedAt: "desc" }] : [{ createdAt: "desc" }],
      skip: (page - 1) * PER_PAGE,
      take: PER_PAGE,
      select: {
        id: true,
        kind: true,
        caption: true,
        status: true,
        videoStatus: true,
        videoError: true,
        videoUrl: true,
        videoHash: true,
        coverUrl: true,
        durationSec: true,
        auto: true,
        bgmName: true,
        scheduledAt: true,
        postedAt: true,
        permalink: true,
        errorMessage: true,
        attempts: true,
        post: { select: { variant: true, script: true, article: { select: { title: true, author: { select: { snsX: true, snsThreads: true } } } } } },
      },
    }),
    prisma.instagramPost.findMany({
      where: candidateWhere,
      orderBy: { createdAt: "desc" },
      take: CANDIDATES,
      select: { id: true, variant: true, status: true, article: { select: { title: true } }, reels: { select: { kind: true } } },
    }),
    prisma.instagramPost.count({ where: candidateWhere }),
  ]);

  const reels: ReelRow[] = rows.map((row) => {
    const script = parseScript(row.post.script);
    const options = resolveRenderOptions(settings.content, row.post.article.author);
    const kind = reelKindOf(row.kind);
    return {
      id: row.id,
      kind,
      title: row.post.article.title,
      variantLabel: igVariantLabel(row.post.variant),
      status: row.status,
      videoStatus: row.videoStatus,
      videoError: row.videoError,
      videoUrl: row.videoUrl,
      coverUrl: row.coverUrl,
      durationSec: row.durationSec,
      lookLabel: kind === "story" ? lookFor(row.id).pattern.label : script ? `項目${script.slides.length}個のまとめ` : "まとめ",
      auto: row.auto,
      bgmName: row.bgmName,
      /** 台本・設定が変わったのに、動画が作り直されていない */
      stale: !script || row.videoHash !== expectedReelHash(row.id, kind, script, options),
      caption: row.caption,
      scheduledLabel: row.scheduledAt ? formatJst(row.scheduledAt) : null,
      scheduledInput: row.scheduledAt ? toJstInputValue(row.scheduledAt) : "",
      postedLabel: row.postedAt ? formatJst(row.postedAt) : null,
      permalink: row.permalink,
      errorMessage: row.errorMessage,
      attempts: row.attempts,
    };
  });

  // 音源の一覧(R2の読み込みに失敗しても、ページは開く)
  const bgm = await listBgmTracks().then(
    (tracks) => ({ tracks, error: undefined }),
    (error: unknown) => ({ tracks: null, error: error instanceof Error ? error.message : "原因不明" })
  );

  const totalPages = Math.max(1, Math.ceil(total / PER_PAGE));
  const href = (next: { filter?: FilterKey; kind?: ReelKind | "all"; page?: number }) => {
    const search = new URLSearchParams();
    search.set("filter", next.filter ?? filter);
    const nextKind = next.kind ?? kindFilter;
    if (nextKind !== "all") search.set("kind", nextKind);
    if (next.page && next.page > 1) search.set("page", String(next.page));
    return `/admin/instagram/reels?${search.toString()}`;
  };

  return (
    <div>
      <Link href="/admin/instagram" className="text-xs text-accent-dark hover:underline">
        ← Instagram投稿(カルーセル)へ
      </Link>
      <h1 className="mt-2 font-display text-xl font-black">Instagramストーリー・リール</h1>
      <p className="mt-2 text-sm text-foreground-muted">
        カルーセル投稿の台本から、縦型の動画を2種類作って投稿します。<span className="font-semibold">ストーリー</span>は、投稿の表紙に文字やステッカーが動く約6秒の告知動画(24時間で消えます)。
        <span className="font-semibold">リール</span>は、投稿の内容を1枚のページにまとめ、要点が1つずつ出てくる動画です。
        承認すると、設定の曜日・時間帯のうち、動画だけの枠(種別ごとに1日1本まで。カルーセルの枠とは別)に、自動で投稿されます。自動作成をオンにすると、フィードの投稿のあと、自動で作って投稿します。
        Instagramの連携・投稿する曜日と時間帯は、「Instagram投稿」のページで設定します。
      </p>
      {!settings.connected && (
        <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600">Instagramが未連携です。「Instagram投稿」のページで、アクセストークンを登録してください(連携するまで、承認・投稿はできません)。</p>
      )}

      <div className="mt-6">
        <ReelAutoPanel initial={settings.reel} min={REEL_DELAY_HOURS_MIN} max={REEL_DELAY_HOURS_MAX} />
        <ReelBgmPanel tracks={bgm.tracks} enabled={settings.reel.bgm} error={bgm.error} />
      </div>

      <div className="mt-6">
        <CreateReelPanel
          candidates={candidates.map((c) => ({
            postId: c.id,
            title: c.article.title,
            variantLabel: igVariantLabel(c.variant),
            statusLabel: isIgStatus(c.status) ? IG_STATUS_LABELS[c.status] : c.status,
            has: { story: c.reels.some((r) => r.kind === "story"), reel: c.reels.some((r) => r.kind === "reel") },
          }))}
          total={candidateTotal}
        />
      </div>

      <h2 className="mt-8 text-sm font-bold">ストーリー・リールの一覧</h2>
      <nav className="mt-3 flex flex-wrap gap-1.5 text-xs">
        {(["all", ...REEL_KINDS] as const).map((key) => (
          <Link
            key={key}
            href={href({ kind: key })}
            className={`rounded-full border px-3 py-1 font-semibold ${key === kindFilter ? "border-pink-400 bg-pink-50 text-pink-700" : "border-border hover:border-pink-400 hover:text-pink-700"}`}
          >
            {key === "all" ? "すべての種別" : REEL_KIND_LABELS[key]}
          </Link>
        ))}
      </nav>
      <nav className="mt-2 flex flex-wrap gap-1.5 text-xs">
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

      <ReelCards reels={reels} connected={settings.connected} />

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
