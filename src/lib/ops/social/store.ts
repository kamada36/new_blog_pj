import { prisma } from "@/lib/prisma";

// SNSの数字をDBへ書き込む。同じ(SNS, 投稿, 日)は上書き(何度取り込んでも結果が同じ)。1回のSQLで複数行を書く
// (NetlifyからDB(シンガポール)への往復を減らすため。lib/ops/store.ts と同じ方針)。

export interface SocialMetricRow {
  platform: "instagram" | "threads" | "x";
  externalId: string;
  date: string;
  postRef: string | null;
  articleId: string | null;
  kind: "carousel" | "reel" | "main" | "reply";
  postedAt: Date | null;
  views: number;
  reach: number;
  likes: number;
  replies: number;
  reposts: number;
  saves: number;
  shares: number;
  /** リールの平均視聴時間(ミリ秒)。リール以外は省略(0) */
  avgWatchMs?: number;
}

type Db = Pick<typeof prisma, "$executeRaw">;
const CHUNK = 1000;

export async function upsertSocialMetrics(rows: SocialMetricRow[], db: Db = prisma): Promise<number> {
  for (let i = 0; i < rows.length; i += CHUNK) {
    const part = rows.slice(i, i + CHUNK);
    await db.$executeRaw`
      INSERT INTO "OpsSocialMetricDaily" ("platform", "externalId", "date", "postRef", "articleId", "kind", "postedAt", "views", "reach", "likes", "replies", "reposts", "saves", "shares", "avgWatchMs", "updatedAt")
      SELECT v."platform", v."externalId", v."date", NULLIF(v."postRef", ''), NULLIF(v."articleId", ''), v."kind", NULLIF(v."postedAt", '')::timestamp,
             v."views", v."reach", v."likes", v."replies", v."reposts", v."saves", v."shares", v."avgWatchMs", (NOW() AT TIME ZONE 'UTC')
      FROM unnest(
        ${part.map((r) => r.platform)}::text[],
        ${part.map((r) => r.externalId)}::text[],
        ${part.map((r) => r.date)}::text[],
        ${part.map((r) => r.postRef ?? "")}::text[],
        ${part.map((r) => r.articleId ?? "")}::text[],
        ${part.map((r) => r.kind)}::text[],
        ${part.map((r) => (r.postedAt ? r.postedAt.toISOString() : ""))}::text[],
        ${part.map((r) => r.views)}::int[],
        ${part.map((r) => r.reach)}::int[],
        ${part.map((r) => r.likes)}::int[],
        ${part.map((r) => r.replies)}::int[],
        ${part.map((r) => r.reposts)}::int[],
        ${part.map((r) => r.saves)}::int[],
        ${part.map((r) => r.shares)}::int[],
        ${part.map((r) => r.avgWatchMs ?? 0)}::int[]
      ) AS v("platform", "externalId", "date", "postRef", "articleId", "kind", "postedAt", "views", "reach", "likes", "replies", "reposts", "saves", "shares", "avgWatchMs")
      ON CONFLICT ("platform", "externalId", "date") DO UPDATE SET
        "postRef" = COALESCE(EXCLUDED."postRef", "OpsSocialMetricDaily"."postRef"),
        "articleId" = COALESCE(EXCLUDED."articleId", "OpsSocialMetricDaily"."articleId"),
        "kind" = EXCLUDED."kind",
        "postedAt" = COALESCE(EXCLUDED."postedAt", "OpsSocialMetricDaily"."postedAt"),
        "views" = EXCLUDED."views", "reach" = EXCLUDED."reach", "likes" = EXCLUDED."likes", "replies" = EXCLUDED."replies",
        "reposts" = EXCLUDED."reposts", "saves" = EXCLUDED."saves", "shares" = EXCLUDED."shares", "avgWatchMs" = EXCLUDED."avgWatchMs",
        "updatedAt" = EXCLUDED."updatedAt"`;
  }
  return rows.length;
}

export interface AccountDailyRow {
  platform: "instagram" | "threads" | "x";
  date: string;
  followers: number;
}

export async function upsertAccountDaily(rows: AccountDailyRow[], db: Db = prisma): Promise<number> {
  if (rows.length === 0) return 0;
  await db.$executeRaw`
    INSERT INTO "OpsAccountDaily" ("platform", "date", "followers", "updatedAt")
    SELECT v."platform", v."date", v."followers", (NOW() AT TIME ZONE 'UTC')
    FROM unnest(${rows.map((r) => r.platform)}::text[], ${rows.map((r) => r.date)}::text[], ${rows.map((r) => r.followers)}::int[]) AS v("platform", "date", "followers")
    ON CONFLICT ("platform", "date") DO UPDATE SET "followers" = EXCLUDED."followers", "updatedAt" = EXCLUDED."updatedAt"`;
  return rows.length;
}
