import { prisma } from "@/lib/prisma";
import { jstDateKey } from "@/lib/viewAnalytics";
import { addDaysToDateKey } from "./schedule";
import { generateNextBatch, rephraseNextBatch, scheduleApprovedPosts } from "./store";
import type { rephraseSnsPost, generateSnsPosts } from "./generate";

// 毎週日曜の「数週間先の投稿案」の自動作成(運用の自動化)。承認は人が行う。
//   1. 投稿文のまだ無い公開記事の文面を、AIで作る
//   2. 狙いの週(日曜に動かすと、来週の次の週の月〜日)の空いている枠に、順番制で投稿を割り当てる(承認前の文面は、承認待ちのまま日付だけ予約する)
//   3. 使い切った文面をもう一度使う分は、AIが言い回しを変える
// 承認されないまま投稿日を過ぎた予約は、自動で解除される(承認なしには、投稿ツールに渡らない)。
// 何度動かしても、空いている枠を埋めるだけなので、結果は変わらない。

const SETTING_ID = "default";
export const WEEKLY_LIMITS = { postsPerDay: { min: 1, max: 10 }, weeksAhead: { min: 1, max: 4 } } as const;
/** 1回の実行で、AIの処理に使う時間の上限(バックグラウンド関数は最大15分。取り込みなど他の処理の分を残す) */
const DEFAULT_BUDGET_MS = 5 * 60 * 1000;

export interface WeeklySettings {
  enabled: boolean;
  postsPerDay: number;
  weeksAhead: number;
}

export async function getWeeklySettings(): Promise<WeeklySettings> {
  const row = await prisma.snsSetting.findUnique({ where: { id: SETTING_ID }, select: { weeklyAuto: true, weeklyPostsPerDay: true, weeklyWeeksAhead: true } });
  return { enabled: row?.weeklyAuto ?? false, postsPerDay: row?.weeklyPostsPerDay ?? 3, weeksAhead: row?.weeklyWeeksAhead ?? 2 };
}

export function validateWeeklySettings(input: WeeklySettings): string | null {
  const { postsPerDay, weeksAhead } = WEEKLY_LIMITS;
  if (!Number.isInteger(input.postsPerDay) || input.postsPerDay < postsPerDay.min || input.postsPerDay > postsPerDay.max) {
    return `1日の投稿数は、${postsPerDay.min}〜${postsPerDay.max}の整数で指定してください。`;
  }
  if (!Number.isInteger(input.weeksAhead) || input.weeksAhead < weeksAhead.min || input.weeksAhead > weeksAhead.max) {
    return `何週先かは、${weeksAhead.min}〜${weeksAhead.max}の整数で指定してください。`;
  }
  return null;
}

export async function saveWeeklySettings(input: WeeklySettings): Promise<void> {
  const data = { weeklyAuto: input.enabled, weeklyPostsPerDay: input.postsPerDay, weeklyWeeksAhead: input.weeksAhead };
  await prisma.snsSetting.upsert({ where: { id: SETTING_ID }, create: { id: SETTING_ID, ...data }, update: data });
}

/** 日本時間の日付キーの曜日(0=日曜) */
export function weekdayOf(dateKey: string): number {
  return new Date(`${dateKey}T00:00:00Z`).getUTCDay();
}

/** その日を含む週の月曜 */
export function mondayOf(dateKey: string): string {
  return addDaysToDateKey(dateKey, -((weekdayOf(dateKey) + 6) % 7));
}

/** 自動で作る週の月曜。今週(月曜始まり)から weeksAhead 週先。日曜に動かして weeksAhead=2 なら、来週の次の週になる。 */
export function targetWeekStart(today: string, weeksAhead: number): string {
  return addDaysToDateKey(mondayOf(today), 7 * weeksAhead);
}

/** 今日より後の、最初の月曜 */
export function nextMondayAfter(today: string): string {
  return addDaysToDateKey(today, ((8 - weekdayOf(today)) % 7) || 7);
}

export interface WeeklySummary {
  /** ok: 作成した(空き枠が無くて何も増えなかった場合も含む) / skipped: 一時停止中 / error: 失敗 */
  status: "ok" | "skipped" | "error";
  reason?: string;
  /** 自動で作った週(月曜〜日曜) */
  start: string;
  end: string;
  /** 文面を新しく作った記事の数 */
  generatedArticles: number;
  scheduled: number;
  reused: number;
  rephrased: number;
  emptySlots: number;
  /** その週の、承認待ちの投稿の数 */
  awaitingApproval: number;
  /** 作成・承認待ちで枠が空いた原因の記事(最大5件) */
  waiting: string[];
  errors: string[];
}

export interface WeeklyDeps {
  generate?: typeof generateSnsPosts;
  rephrase?: typeof rephraseSnsPost;
}

export async function countAwaitingApproval(start: string, end: string): Promise<number> {
  return prisma.snsPost.count({ where: { status: "draft", scheduledDate: { gte: start, lte: end } } });
}

/**
 * 週次の自動作成の1回分。設定がオフ、または日曜でなければ null(何もしない)。
 * force が true なら、曜日を問わず動かす(テスト・手動用)。
 */
export async function runWeeklyPlan(
  options: { now?: Date; force?: boolean; heartbeat?: () => Promise<unknown>; budgetMs?: number; deps?: WeeklyDeps } = {}
): Promise<WeeklySummary | null> {
  const now = options.now ?? new Date();
  const settings = await getWeeklySettings();
  if (!settings.enabled) return null;
  const today = jstDateKey(now);
  if (!options.force && weekdayOf(today) !== 0) return null;

  const start = targetWeekStart(today, settings.weeksAhead);
  const end = addDaysToDateKey(start, 6);
  const summary: WeeklySummary = { status: "ok", start, end, generatedArticles: 0, scheduled: 0, reused: 0, rephrased: 0, emptySlots: 0, awaitingApproval: 0, waiting: [], errors: [] };

  const opsSetting = await prisma.opsSetting.findUnique({ where: { id: "default" }, select: { paused: true } });
  if (opsSetting?.paused) return { ...summary, status: "skipped", reason: "一時停止中のため、作成しませんでした。" };

  const deadline = Date.now() + (options.budgetMs ?? DEFAULT_BUDGET_MS);
  const beat = async () => {
    await options.heartbeat?.();
  };

  // 1. 文面のまだ無い記事の投稿文を作る
  const excludeGenerate: string[] = [];
  while (Date.now() < deadline) {
    await beat();
    const batch = await generateNextBatch(excludeGenerate, { generate: options.deps?.generate });
    summary.generatedArticles += batch.generated;
    for (const failed of batch.failed) {
      excludeGenerate.push(failed.articleId);
      summary.errors.push(`「${failed.title}」の投稿文を作れませんでした: ${failed.error}`);
    }
    if (batch.remaining === 0 || (batch.generated === 0 && batch.failed.length === 0)) break;
  }

  // 2. 狙いの週の空き枠に、順番制で割り当てる(承認前の文面は、承認待ちのまま日付だけ予約する)
  await beat();
  const scheduled = await scheduleApprovedPosts({ postsPerDay: settings.postsPerDay, days: 7, startDate: start, reserveDrafts: true });
  summary.scheduled = scheduled.scheduled;
  summary.reused = scheduled.reused;
  summary.emptySlots = scheduled.emptySlots;
  summary.waiting = scheduled.waiting.slice(0, 5).map((w) => `${w.title}(${w.reason === "noText" ? "文面なし" : "承認待ち"})`);

  // 3. もう一度使う分の言い回しを変える
  const excludeRephrase: string[] = [];
  while (Date.now() < deadline) {
    await beat();
    const batch = await rephraseNextBatch(excludeRephrase, { rephrase: options.deps?.rephrase });
    summary.rephrased += batch.rephrased;
    for (const failed of batch.failed) {
      excludeRephrase.push(failed.postId);
      summary.errors.push(`「${failed.title}」の言い回しを変えられませんでした: ${failed.error}`);
    }
    if (batch.remaining === 0 || (batch.rephrased === 0 && batch.failed.length === 0)) break;
  }
  if (Date.now() >= deadline) summary.errors.push("時間切れのため、一部の処理を途中で止めました(次回の実行や、管理画面の手動の操作で続きができます)。");

  summary.awaitingApproval = await countAwaitingApproval(start, end);
  return summary;
}
