import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { jstTodayKey } from "../dates";
import { upsertAccountDaily, upsertSocialMetrics, type SocialMetricRow } from "./store";

// スプレッドシート側のGASが、X・Threadsの投稿ごとの反応を送ってくる口(POST /api/sns-metrics/)の処理。
// GASは、自分が投稿したときに記録した投稿ID(X_Post_ID・Threads_Post_ID)と、サイトの投稿ID(T列のサイトID)の対応を持っている。
// サイトIDは、メイン投稿が "<SnsPostのid>"、リンクを載せた返信が "<SnsPostのid>_r"。

const MAX_POSTS = 300;
const count = z.number().int().min(0).max(2_000_000_000).optional();

export const metricsPayloadSchema = z.object({
  /** アカウントのフォロワー数(X・Threads)。投稿が無くても送れる */
  accounts: z
    .array(z.object({ platform: z.enum(["x", "threads"]), followers: z.number().int().min(0).max(2_000_000_000) }))
    .max(10)
    .optional(),
  posts: z
    .array(
      z.object({
        siteId: z.string().min(1).max(100),
        platform: z.enum(["x", "threads"]),
        externalId: z.string().min(1).max(100),
        /** 投稿した日時(ISO形式。分かれば) */
        postedAt: z.string().max(40).optional(),
        metrics: z.object({
          views: count,
          likes: count,
          replies: count,
          reposts: count,
          /** 引用(Xの quote_count、Threadsの quotes)。リポストに足して数える */
          quotes: count,
          /** 保存(Xのブックマーク) */
          saves: count,
          shares: count,
        }),
      })
    )
    .max(MAX_POSTS)
    .default([]),
});

export type MetricsPayload = z.infer<typeof metricsPayloadSchema>;

export interface IngestResult {
  accepted: number;
  /** サイトの投稿に対応しなかった件数(手で入れた投稿や、削除された投稿) */
  unknown: number;
  /** 保存したフォロワー数の件数(送られたときだけ) */
  accounts?: number;
}

/** サイトIDから、(SnsPostのid, 返信か)を取り出す。 */
export function parseSiteId(siteId: string): { id: string; reply: boolean } {
  return siteId.endsWith("_r") ? { id: siteId.slice(0, -2), reply: true } : { id: siteId, reply: false };
}

function parsePostedAt(value: string | undefined): Date | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time);
}

/** 受け取った反応を、その日(日本時間)の行として保存する。サイトの投稿に対応しないものは、数えるだけで保存しない。 */
export async function ingestSocialMetrics(payload: MetricsPayload, now: Date = new Date()): Promise<IngestResult> {
  const date = jstTodayKey(now);
  const ids = [...new Set(payload.posts.map((p) => parseSiteId(p.siteId).id))];
  const known = await prisma.snsPost.findMany({ where: { id: { in: ids } }, select: { id: true, articleId: true } });
  const articleById = new Map(known.map((p) => [p.id, p.articleId]));

  const merged = new Map<string, SocialMetricRow>();
  let unknown = 0;
  for (const post of payload.posts) {
    const { id, reply } = parseSiteId(post.siteId);
    const articleId = articleById.get(id);
    if (!articleId) {
      unknown++;
      continue;
    }
    const m = post.metrics;
    merged.set(`${post.platform}\t${post.externalId}`, {
      platform: post.platform,
      externalId: post.externalId,
      date,
      postRef: id,
      articleId,
      kind: reply ? "reply" : "main",
      postedAt: parsePostedAt(post.postedAt),
      views: m.views ?? 0,
      reach: 0,
      likes: m.likes ?? 0,
      replies: m.replies ?? 0,
      reposts: (m.reposts ?? 0) + (m.quotes ?? 0),
      saves: m.saves ?? 0,
      shares: m.shares ?? 0,
    });
  }
  const accepted = await upsertSocialMetrics([...merged.values()]);
  if (payload.accounts && payload.accounts.length > 0) {
    // 同じプラットフォームが複数あれば、後のものを使う
    const byPlatform = new Map(payload.accounts.map((a) => [a.platform, a.followers]));
    const accounts = await upsertAccountDaily([...byPlatform].map(([platform, followers]) => ({ platform, date, followers })));
    return { accepted, unknown, accounts };
  }
  return { accepted, unknown };
}
