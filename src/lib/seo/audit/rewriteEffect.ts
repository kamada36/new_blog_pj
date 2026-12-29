// SEOリライトの「効果測定」。リライトした日の前後で、同じ日数ぶんの検索実績(表示回数)を比べる。
// 考え方は、運用の「成長フェーズ」の効果測定(ops/growth/effect.ts)と同じで、判定の部品もそれを使う。
//   ・リライトした日(日本時間)は、前後どちらにも含めない。反映後14日未満は「測定待ち」、14〜27日は「途中経過」、28日以上で「確定」
//   ・サイト全体の増減(季節・Googleの変動)を除くため、リライトも編集もしていない記事の増減(対照)で割って補正する
//   ・表示が少ないサイトなので、前後の合計が少ないときは「判断できない」とする
// 日次の実績(OpsMetricDaily)は、全記事ぶんを1回の問い合わせで読み、ここでは計算だけをする(DBのテーブルは増やさない)。
import { effectWindows, judgeEffect, type EffectState, type EffectVerdict, type PeriodStats } from "../../ops/growth/effect";

export interface DailyMetric {
  articleId: string;
  date: string;
  impressions: number;
  clicks: number;
  /** 順位×表示回数 */
  positionSum: number;
}

export interface RewriteEffect {
  state: EffectState;
  verdict: EffectVerdict | null;
  appliedDate: string;
  daysAfter: number;
  windowDays: number;
  before: PeriodStats | null;
  after: PeriodStats | null;
  adjustedRatio: number | null;
  note: string;
  /** 同じ期間にほかの変更があり、効果を切り分けられないときの説明 */
  confounded: string | null;
}

/** 日次の実績を、記事ごとにまとめる。 */
export function groupDaily(rows: DailyMetric[]): Map<string, DailyMetric[]> {
  const map = new Map<string, DailyMetric[]>();
  for (const row of rows) {
    const list = map.get(row.articleId) ?? [];
    list.push(row);
    map.set(row.articleId, list);
  }
  return map;
}

function sumStats(rows: DailyMetric[] | undefined, start: string, end: string): PeriodStats {
  let impressions = 0;
  let clicks = 0;
  let positionSum = 0;
  for (const r of rows ?? []) {
    if (r.date < start || r.date > end) continue;
    impressions += r.impressions;
    clicks += r.clicks;
    positionSum += r.positionSum;
  }
  return { impressions, clicks, position: impressions > 0 ? Math.round((positionSum / impressions) * 100) / 100 : null };
}

function controlSum(byArticle: Map<string, DailyMetric[]>, exclude: Set<string>, start: string, end: string): number {
  let total = 0;
  for (const [articleId, rows] of byArticle) {
    if (exclude.has(articleId)) continue;
    total += sumStats(rows, start, end).impressions;
  }
  return total;
}

export interface MeasureInput {
  articleId: string;
  /** リライトした日(日本時間 yyyy-MM-dd) */
  appliedDate: string;
  byArticle: Map<string, DailyMetric[]>;
  /** 対照から外す記事(リライト・編集をした記事) */
  touched: Set<string>;
  /** 取り込み済みの最新・最古の日付 */
  latest: string | null;
  earliest: string | null;
  /** 同じ記事で、前後の期間にあった、ほかの変更の日付(リライトの重複・タイトルメタの最適化・成長プランの反映) */
  otherChangeDates: string[];
}

export function measureRewrite(input: MeasureInput): RewriteEffect {
  const base: RewriteEffect = { state: "waiting", verdict: null, appliedDate: input.appliedDate, daysAfter: 0, windowDays: 0, before: null, after: null, adjustedRatio: null, note: "", confounded: null };
  if (!input.latest) return { ...base, note: "まだ実績のデータが取り込まれていません。" };
  const windows = effectWindows(input.appliedDate, input.latest, input.earliest);
  if (windows.state === "waiting") return { ...base, daysAfter: windows.daysAfter, note: `リライトから${windows.daysAfter}日です。14日たつと、途中経過を出します。` };
  if (windows.state === "unavailable") {
    return { ...base, state: "unavailable", daysAfter: windows.daysAfter, note: "リライト前の実績のデータが足りないため(データの取り込みを始める前のリライト)、測定できません。" };
  }

  const rows = input.byArticle.get(input.articleId);
  const before = sumStats(rows, windows.beforeStart, windows.beforeEnd);
  const after = sumStats(rows, windows.afterStart, windows.afterEnd);
  const judged = judgeEffect({
    before,
    after,
    controlBefore: controlSum(input.byArticle, input.touched, windows.beforeStart, windows.beforeEnd),
    controlAfter: controlSum(input.byArticle, input.touched, windows.afterStart, windows.afterEnd),
  });
  const confounded = input.otherChangeDates.some((d) => d >= windows.beforeStart && d <= windows.afterEnd && d !== input.appliedDate)
    ? "同じ期間に、ほかの変更(別のリライト・タイトルやメタの最適化・成長プランの反映)もあるため、どれの効果かは切り分けられません。"
    : null;
  const interim = windows.state === "interim" ? `【途中経過・リライト後${windows.windowDays}日間で比較】` : "";
  return {
    state: windows.state,
    verdict: judged.verdict,
    appliedDate: input.appliedDate,
    daysAfter: windows.daysAfter,
    windowDays: windows.windowDays,
    before,
    after,
    adjustedRatio: judged.adjustedRatio,
    note: `${interim}${judged.note}`,
    confounded,
  };
}

export interface RewriteLogEntry {
  articleId: string;
  status: string;
  createdAt: Date;
}

/**
 * リライトの履歴から、「いま有効なリライト」の日付(日本時間)を記事ごとに求める。
 *   最後の履歴が success のもの = 有効(元に戻した/失敗は除く)。日付はその履歴の日。
 *   同じ記事の、それ以前の success の日付は、重複する変更として返す。
 */
export function effectiveRewrites(logs: RewriteLogEntry[], toDateKey: (d: Date) => string): Map<string, { appliedDate: string; earlier: string[] }> {
  const byArticle = new Map<string, RewriteLogEntry[]>();
  for (const log of [...logs].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    if (log.status !== "success" && log.status !== "reverted") continue;
    const list = byArticle.get(log.articleId) ?? [];
    list.push(log);
    byArticle.set(log.articleId, list);
  }
  const out = new Map<string, { appliedDate: string; earlier: string[] }>();
  for (const [articleId, list] of byArticle) {
    const last = list[list.length - 1];
    if (last.status !== "success") continue;
    out.set(articleId, { appliedDate: toDateKey(last.createdAt), earlier: list.slice(0, -1).filter((l) => l.status === "success").map((l) => toDateKey(l.createdAt)) });
  }
  return out;
}
