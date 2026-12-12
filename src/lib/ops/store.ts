import { prisma } from "@/lib/prisma";
import type { Ga4PageRow, Ga4TrafficRow, GscPageRow, GscQueryRow } from "./sources";

// 取り込んだ数字をDBへ書き込む。件数が多くなるため、1回の書き込みは複数行を1つのSQLで済ませる
// (Prismaの1行ずつの更新を並べると、NetlifyからDB(シンガポール)への往復が積み重なって遅い・トランザクションの5秒制限に当たる)。
// 同じ (日付, パス) の行を何度書いても結果が変わらないよう、すべて「なければ追加、あればその列だけ上書き」にする。
// Search Console由来の列とGA4由来の列は別々に書くので、片方だけ取り込めた日でも、もう一方の値は消えない。

const CHUNK_SIZE = 1500;

type Db = Pick<typeof prisma, "$executeRaw">;

function chunks<T>(rows: T[]): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < rows.length; i += CHUNK_SIZE) result.push(rows.slice(i, i + CHUNK_SIZE));
  return result;
}

/** articleId の無い行は空文字で渡し、SQL側で NULL にする(配列にNULLを混ぜるとドライバ側で扱いが不安定なため) */
const idOrEmpty = (articleIds: Map<string, string>, path: string) => articleIds.get(path) ?? "";

export async function upsertGscPages(rows: GscPageRow[], articleIds: Map<string, string>, db: Db = prisma): Promise<number> {
  for (const part of chunks(rows)) {
    await db.$executeRaw`
      INSERT INTO "OpsMetricDaily" ("date", "path", "articleId", "gscImpressions", "gscClicks", "gscPositionSum", "updatedAt")
      SELECT v."date", v."path", NULLIF(v."articleId", ''), v."impressions", v."clicks", v."positionSum", (NOW() AT TIME ZONE 'UTC')
      FROM unnest(
        ${part.map((r) => r.date)}::text[],
        ${part.map((r) => r.path)}::text[],
        ${part.map((r) => idOrEmpty(articleIds, r.path))}::text[],
        ${part.map((r) => r.impressions)}::int[],
        ${part.map((r) => r.clicks)}::int[],
        ${part.map((r) => r.position * r.impressions)}::float8[]
      ) AS v("date", "path", "articleId", "impressions", "clicks", "positionSum")
      ON CONFLICT ("date", "path") DO UPDATE SET
        "articleId" = COALESCE(EXCLUDED."articleId", "OpsMetricDaily"."articleId"),
        "gscImpressions" = EXCLUDED."gscImpressions",
        "gscClicks" = EXCLUDED."gscClicks",
        "gscPositionSum" = EXCLUDED."gscPositionSum",
        "updatedAt" = EXCLUDED."updatedAt"`;
  }
  return rows.length;
}

export async function upsertGscQueries(rows: GscQueryRow[], articleIds: Map<string, string>, db: Db = prisma): Promise<number> {
  for (const part of chunks(rows)) {
    await db.$executeRaw`
      INSERT INTO "OpsQueryDaily" ("date", "path", "query", "articleId", "impressions", "clicks", "position", "updatedAt")
      SELECT v."date", v."path", v."query", NULLIF(v."articleId", ''), v."impressions", v."clicks", v."position", (NOW() AT TIME ZONE 'UTC')
      FROM unnest(
        ${part.map((r) => r.date)}::text[],
        ${part.map((r) => r.path)}::text[],
        ${part.map((r) => r.query)}::text[],
        ${part.map((r) => idOrEmpty(articleIds, r.path))}::text[],
        ${part.map((r) => r.impressions)}::int[],
        ${part.map((r) => r.clicks)}::int[],
        ${part.map((r) => r.position)}::float8[]
      ) AS v("date", "path", "query", "articleId", "impressions", "clicks", "position")
      ON CONFLICT ("date", "path", "query") DO UPDATE SET
        "articleId" = COALESCE(EXCLUDED."articleId", "OpsQueryDaily"."articleId"),
        "impressions" = EXCLUDED."impressions",
        "clicks" = EXCLUDED."clicks",
        "position" = EXCLUDED."position",
        "updatedAt" = EXCLUDED."updatedAt"`;
  }
  return rows.length;
}

export async function upsertGa4Pages(rows: Ga4PageRow[], articleIds: Map<string, string>, db: Db = prisma): Promise<number> {
  for (const part of chunks(rows)) {
    await db.$executeRaw`
      INSERT INTO "OpsMetricDaily" ("date", "path", "articleId", "ga4Views", "ga4Users", "ga4Sessions", "ga4EngagedSec", "updatedAt")
      SELECT v."date", v."path", NULLIF(v."articleId", ''), v."views", v."users", v."sessions", v."engagedSec", (NOW() AT TIME ZONE 'UTC')
      FROM unnest(
        ${part.map((r) => r.date)}::text[],
        ${part.map((r) => r.path)}::text[],
        ${part.map((r) => idOrEmpty(articleIds, r.path))}::text[],
        ${part.map((r) => r.views)}::int[],
        ${part.map((r) => r.users)}::int[],
        ${part.map((r) => r.sessions)}::int[],
        ${part.map((r) => r.engagedSec)}::int[]
      ) AS v("date", "path", "articleId", "views", "users", "sessions", "engagedSec")
      ON CONFLICT ("date", "path") DO UPDATE SET
        "articleId" = COALESCE(EXCLUDED."articleId", "OpsMetricDaily"."articleId"),
        "ga4Views" = EXCLUDED."ga4Views",
        "ga4Users" = EXCLUDED."ga4Users",
        "ga4Sessions" = EXCLUDED."ga4Sessions",
        "ga4EngagedSec" = EXCLUDED."ga4EngagedSec",
        "updatedAt" = EXCLUDED."updatedAt"`;
  }
  return rows.length;
}

export async function upsertGa4Traffic(rows: Ga4TrafficRow[], articleIds: Map<string, string>, db: Db = prisma): Promise<number> {
  for (const part of chunks(rows)) {
    await db.$executeRaw`
      INSERT INTO "OpsTrafficDaily" ("date", "path", "source", "medium", "articleId", "sessions", "views", "updatedAt")
      SELECT v."date", v."path", v."source", v."medium", NULLIF(v."articleId", ''), v."sessions", v."views", (NOW() AT TIME ZONE 'UTC')
      FROM unnest(
        ${part.map((r) => r.date)}::text[],
        ${part.map((r) => r.path)}::text[],
        ${part.map((r) => r.source)}::text[],
        ${part.map((r) => r.medium)}::text[],
        ${part.map((r) => idOrEmpty(articleIds, r.path))}::text[],
        ${part.map((r) => r.sessions)}::int[],
        ${part.map((r) => r.views)}::int[]
      ) AS v("date", "path", "source", "medium", "articleId", "sessions", "views")
      ON CONFLICT ("date", "path", "source", "medium") DO UPDATE SET
        "articleId" = COALESCE(EXCLUDED."articleId", "OpsTrafficDaily"."articleId"),
        "sessions" = EXCLUDED."sessions",
        "views" = EXCLUDED."views",
        "updatedAt" = EXCLUDED."updatedAt"`;
  }
  return rows.length;
}
