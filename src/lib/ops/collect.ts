import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { collectRange, jstTodayKey } from "./dates";
import { notifyRevalidation } from "@/lib/ai/jobs/revalidate";
import { notifyAfterCollect } from "./afterCollect";
import { runOptimizeStep, type OptimizeSummary } from "./optimize/run";
import { runGrowthStep, type GrowthSummary } from "./growth/run";
import { buildArticleIndex } from "./paths";
import { collectInstagram } from "./social/instagram";
import { runWeeklyPlan, type WeeklySummary } from "@/lib/sns/weekly";
import { runInstagramWeekly, type InstagramWeeklySummary } from "@/lib/instagram/weekly";
import { fetchGa4Daily, fetchGscDaily, type SourceStatus } from "./sources";
import { upsertGa4Pages, upsertGa4Traffic, upsertGscPages, upsertGscQueries } from "./store";

// Search Console・GA4の日次の数字を取り込む処理本体(定期実行・管理画面の手動実行の両方から使う)。
// 実行の1回分を OpsRun に記録する。同じ期間を何度取り込んでも結果は同じ(上書き)なので、失敗しても次回の実行で補われる。

export const COLLECT_KIND = "collect";
/** 心拍が止まって、この時間を過ぎた実行中の記録は「中断」とみなして、新しい実行を妨げない */
const STALE_MS = 20 * 60 * 1000;
const RUN_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export type RunTrigger = "schedule" | "manual";

export interface CollectParams {
  start: string;
  end: string;
  days: number;
}

export interface SourceSummary {
  status: SourceStatus;
  reason?: string;
  /** 書き込んだ件数(データ源ごとに、日付×ページの行数など) */
  counts: Record<string, number>;
}

export interface CollectResult {
  gsc: SourceSummary;
  ga4: SourceSummary;
  /** 段階3で追加。それ以前の実行の記録には無い */
  instagram?: SourceSummary;
  /** 段階4で追加。タイトル・メタの最適化の、この回の結果 */
  optimize?: OptimizeSummary;
  growth?: GrowthSummary;
  /** SNS投稿案の週次の自動作成(日曜に、設定がオンのときだけ) */
  sns?: WeeklySummary;
  /** Instagram投稿案の週次の自動作成(日曜に、設定がオンのときだけ) */
  instagramWeekly?: InstagramWeeklySummary;
}

export class RunAlreadyActiveError extends Error {
  constructor() {
    super("取り込みが実行中です。終わってから、もう一度お試しください。");
  }
}

/** 実行中の記録(心拍が止まっていないもの)があるか。 */
export async function hasActiveRun(): Promise<boolean> {
  const active = await prisma.opsRun.count({
    where: { kind: COLLECT_KIND, status: "running", updatedAt: { gt: new Date(Date.now() - STALE_MS) } },
  });
  return active > 0;
}

/** 実行の記録を作る。すでに実行中なら RunAlreadyActiveError。古い記録の掃除もここで行う。 */
export async function createCollectRun(options: { days: number; trigger: RunTrigger; now?: Date }) {
  const now = options.now ?? new Date();
  await prisma.opsRun.deleteMany({ where: { startedAt: { lt: new Date(now.getTime() - RUN_RETENTION_MS) } } });
  // 古いまま「実行中」で残った記録は、中断として閉じる
  await prisma.opsRun.updateMany({
    where: { kind: COLLECT_KIND, status: "running", updatedAt: { lt: new Date(now.getTime() - STALE_MS) } },
    data: { status: "error", errorMessage: "処理が途中で止まりました(時間切れまたは中断)。", finishedAt: now },
  });
  if (await hasActiveRun()) throw new RunAlreadyActiveError();
  const range = collectRange(options.days, now);
  return prisma.opsRun.create({
    data: { kind: COLLECT_KIND, trigger: options.trigger, params: range as unknown as Prisma.InputJsonValue },
  });
}

function parseParams(value: unknown): CollectParams | null {
  if (!value || typeof value !== "object") return null;
  const { start, end, days } = value as Record<string, unknown>;
  return typeof start === "string" && typeof end === "string" && typeof days === "number" ? { start, end, days } : null;
}

/** 記録済みの実行(OpsRun)を実行する。結果は記録に書く。例外は投げない。 */
export async function executeCollectRun(runId: string, options: { signal?: AbortSignal } = {}): Promise<void> {
  const run = await prisma.opsRun.findUnique({ where: { id: runId } });
  if (!run || run.status !== "running") return;
  const params = parseParams(run.params);
  if (!params) {
    await prisma.opsRun.update({ where: { id: runId }, data: { status: "error", errorMessage: "取り込みの期間が正しくありません。", finishedAt: new Date() } });
    return;
  }

  const heartbeat = () => prisma.opsRun.update({ where: { id: runId }, data: { updatedAt: new Date() } }).catch(() => undefined);

  try {
    const articles = await prisma.article.findMany({ select: { id: true, slug: true } });
    const index = buildArticleIndex(articles);
    const articleIdsFor = (paths: Iterable<string>) => {
      const map = new Map<string, string>();
      for (const path of paths) {
        const id = index.get(path);
        if (id) map.set(path, id);
      }
      return map;
    };

    const range = { start: params.start, end: params.end };
    const [gscFetched, ga4Fetched] = await Promise.all([fetchGscDaily(range, options), fetchGa4Daily(range, options)]);
    await heartbeat();

    const gsc: SourceSummary = { status: gscFetched.status, reason: gscFetched.reason, counts: {} };
    if (gscFetched.rows.pages.length > 0) {
      const ids = articleIdsFor([...gscFetched.rows.pages, ...gscFetched.rows.queries].map((r) => r.path));
      gsc.counts.pages = await upsertGscPages(gscFetched.rows.pages, ids);
      await heartbeat();
      gsc.counts.queries = await upsertGscQueries(gscFetched.rows.queries, ids);
    }

    const ga4: SourceSummary = { status: ga4Fetched.status, reason: ga4Fetched.reason, counts: {} };
    if (ga4Fetched.rows.pages.length > 0) {
      await heartbeat();
      const ids = articleIdsFor([...ga4Fetched.rows.pages, ...ga4Fetched.rows.traffic].map((r) => r.path));
      ga4.counts.pages = await upsertGa4Pages(ga4Fetched.rows.pages, ids);
      ga4.counts.traffic = await upsertGa4Traffic(ga4Fetched.rows.traffic, ids);
    }

    // Instagramの投稿ごとの反応・フォロワー数(連携していなければスキップ)。失敗しても、他の取り込みには影響させない
    await heartbeat();
    const instagram = await collectInstagram().catch(
      (error): SourceSummary => ({ status: "error", reason: `Instagramの取り込みに失敗しました(${error instanceof Error ? error.message : String(error)})。`, counts: {} })
    );

    // タイトル・メタの最適化(評価と、変更案の作成)。失敗しても、取り込みの結果には影響させない
    await heartbeat();
    const optimize = await runOptimizeStep({ heartbeat }).catch(
      (error): OptimizeSummary => ({ status: "error", reason: `最適化に失敗しました(${error instanceof Error ? error.message : String(error)})。`, mode: "shadow", evaluated: [], created: [], errors: [] })
    );
    // 成長のための改善プラン(本文の追記・内部リンクの案)。記事は変えない。失敗しても、取り込みの結果には影響させない
    await heartbeat();
    const growth = await runGrowthStep({ heartbeat }).catch((error): GrowthSummary => ({ status: "error", reason: `改善プランの作成に失敗しました(${error instanceof Error ? error.message : String(error)})。`, created: [], errors: [] }));
    // SNS投稿案の週次の自動作成(日曜で、設定がオンのときだけ動く)。失敗しても、取り込みの結果には影響させない
    await heartbeat();
    const sns = await runWeeklyPlan({ heartbeat }).catch(
      (error): WeeklySummary => ({ status: "error", reason: `SNS投稿案の自動作成に失敗しました(${error instanceof Error ? error.message : String(error)})。`, start: "", end: "", generatedArticles: 0, scheduled: 0, reused: 0, rephrased: 0, emptySlots: 0, awaitingApproval: 0, waiting: [], errors: [] })
    );
    // Instagram投稿案の週次の自動作成(日曜で、設定がオンのときだけ動く)
    await heartbeat();
    const instagramWeekly = await runInstagramWeekly({ heartbeat }).catch(
      (error): InstagramWeeklySummary => ({ status: "error", reason: `Instagram投稿案の自動作成に失敗しました(${error instanceof Error ? error.message : String(error)})。`, start: "", end: "", created: 0, reservedExisting: 0, awaitingApproval: 0, needImages: 0, errors: [] })
    );
    // 本番のバックグラウンド関数で記事を変更したときは、公開ページのキャッシュの更新を依頼する(それ以外では何もしない)
    await notifyRevalidation((process.env.DEPLOY_URL || process.env.URL || "").replace(/\/+$/, "") || undefined);

    const result: CollectResult = { gsc, ga4, instagram, optimize, growth, ...(sns ? { sns } : {}), ...(instagramWeekly ? { instagramWeekly } : {}) };
    // 設定済みのデータ源がすべて失敗したときだけ「失敗」。未設定(スキップ)や0件は、失敗にしない
    const statuses = [gsc.status, ga4.status, instagram.status];
    const failed = statuses.includes("error") && !statuses.includes("ok");
    await prisma.opsRun.update({
      where: { id: runId },
      data: {
        status: failed ? "error" : "done",
        result: result as unknown as Prisma.InputJsonValue,
        errorMessage: failed ? [gsc.reason, ga4.reason, instagram.reason].filter(Boolean).join(" / ") : null,
        finishedAt: new Date(),
      },
    });
    await notifyAfterRun(runId);
  } catch (error) {
    console.error("[ops] 取り込みに失敗しました:", error);
    await prisma.opsRun
      .update({
        where: { id: runId },
        data: { status: "error", errorMessage: error instanceof Error ? error.message : String(error), finishedAt: new Date() },
      })
      .catch(() => undefined);
    await notifyAfterRun(runId);
  }
}

/** 取り込みの後の通知(Discord)。失敗しても、取り込みの結果には影響させない。 */
async function notifyAfterRun(runId: string): Promise<void> {
  try {
    await notifyAfterCollect(runId);
  } catch (error) {
    console.error("[ops] 取り込み後の通知に失敗しました:", error);
  }
}

/**
 * 定期実行の入口。1日1回の取り込みを、まだ今日の分が無いときだけ始める(呼ばれる頻度が増えても、1日1回に保たれる)。
 * 日本時間の取り込み開始時刻(午前7時)より前は何もしない。取り込みを始めたら、その実行IDを返す。
 */
export const DAILY_COLLECT_HOUR_JST = 7;
export const DAILY_COLLECT_DAYS = 7;

export async function startDailyCollectIfDue(now: Date = new Date()): Promise<{ runId: string } | null> {
  const jstHour = (now.getUTCHours() + 9) % 24;
  if (jstHour < DAILY_COLLECT_HOUR_JST) return null;
  const todayStart = new Date(`${jstTodayKey(now)}T00:00:00+09:00`);
  const already = await prisma.opsRun.count({
    where: { kind: COLLECT_KIND, trigger: "schedule", status: { in: ["running", "done"] }, startedAt: { gte: todayStart } },
  });
  if (already > 0) return null;
  try {
    const run = await createCollectRun({ days: DAILY_COLLECT_DAYS, trigger: "schedule", now });
    return { runId: run.id };
  } catch (error) {
    if (error instanceof RunAlreadyActiveError) return null;
    throw error;
  }
}
