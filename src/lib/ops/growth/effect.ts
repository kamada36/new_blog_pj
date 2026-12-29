import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { addDays, jstTodayKey } from "../dates";
import { latestDataDate, windowStats } from "../optimize/metrics";
import type { GrowthPlan } from "./generate";

// 改善プランの「効果測定」。反映した日の前後で、同じ日数ぶんの実績を比べる。
//   ・反映日 = プランの中で、いちばん新しく反映した編集の日(日本時間)。その日そのものは、前後どちらにも含めない。
//   ・比べる日数 = 反映後に取り込めた日数(最大28日)。反映前も同じ日数ぶんを使う。反映後14日未満は「測定待ち」、14〜27日は「途中経過」、28日以上で「確定」。
//   ・サイト全体の増減(季節・Googleの変動・取り込みの欠け)を除くため、プランと無関係な記事の表示回数の増減(対照)で割って、補正する。
//   ・表示が少ないサイトなので、前後の表示回数の合計が少ないときは「判断できない」とする(偶然の増減を、効果と取り違えないため)。
// 記事・プランは変えない。DBの項目も増やさない(反映日はプランの編集に記録済み、実績は取り込み済みの日次データから求める)。

export const EFFECT_WINDOW_DAYS = 28;
/** 反映後、これだけの日数のデータがそろうまでは、数字を出さない(測定待ち) */
export const EFFECT_MIN_DAYS = 14;
/** 前後の表示回数の合計がこれ未満なら、増減が偶然かどうか判断できない */
export const EFFECT_MIN_IMPRESSIONS = 20;
/** 補正後の増減が、この割合(±30%)を超えたら、効果あり・悪化とする */
export const EFFECT_CHANGE_RATIO = 0.3;

export type EffectState = "waiting" | "interim" | "final" | "unavailable";
export type EffectVerdict = "improved" | "worse" | "flat" | "unclear";

export interface PeriodStats {
  impressions: number;
  clicks: number;
  position: number | null;
}

export interface EffectWindows {
  state: EffectState;
  /** 反映後に取り込めた日数 */
  daysAfter: number;
  /** 前後それぞれで比べる日数(測定待ち・測定不能のときは 0) */
  windowDays: number;
  beforeStart: string;
  beforeEnd: string;
  afterStart: string;
  afterEnd: string;
}

export interface EffectResult extends EffectWindows {
  appliedDate: string;
  before: PeriodStats | null;
  after: PeriodStats | null;
  /** 対照(プランと無関係な記事)の、反映後 ÷ 反映前の表示回数(求められないとき null) */
  controlRatio: number | null;
  /** 補正後の、反映後 ÷ 反映前の表示回数(反映前が0のとき null) */
  adjustedRatio: number | null;
  verdict: EffectVerdict | null;
  /** 判定・状態の説明 */
  note: string;
  /** 同じ期間に別の変更(タイトル・メタの最適化)があり、効果を切り分けられないときの説明 */
  confounded: string | null;
}

function daysBetween(later: string, earlier: string): number {
  return Math.round((Date.parse(`${later}T00:00:00Z`) - Date.parse(`${earlier}T00:00:00Z`)) / (24 * 60 * 60 * 1000));
}

/** プランの中で、いちばん新しく反映した編集の日(日本時間 yyyy-MM-dd)。反映した編集が無ければ null。 */
export function appliedDateOf(plan: GrowthPlan): string | null {
  const times = plan.ops.filter((o) => o.state === "applied" && o.appliedAt).map((o) => Date.parse(o.appliedAt as string)).filter((t) => !Number.isNaN(t));
  return times.length > 0 ? jstTodayKey(new Date(Math.max(...times))) : null;
}

/** 前後で比べる期間を決める。latest = 取り込み済みの最新の日付、earliest = 最も古い日付。 */
export function effectWindows(appliedDate: string, latest: string, earliest: string | null): EffectWindows {
  const daysAfter = Math.max(0, daysBetween(latest, appliedDate));
  const empty = { daysAfter, windowDays: 0, beforeStart: "", beforeEnd: "", afterStart: "", afterEnd: "" };
  if (daysAfter < EFFECT_MIN_DAYS) return { state: "waiting", ...empty };
  const beforeAvailable = earliest ? Math.max(0, daysBetween(appliedDate, earliest)) : 0;
  const windowDays = Math.min(EFFECT_WINDOW_DAYS, daysAfter, beforeAvailable);
  // 反映前のデータが、反映後の最低日数に満たない(取り込みを始めてまもなく反映した)ときは、測れない
  if (windowDays < EFFECT_MIN_DAYS) return { state: "unavailable", ...empty };
  return {
    state: daysAfter >= EFFECT_WINDOW_DAYS && windowDays >= EFFECT_WINDOW_DAYS ? "final" : "interim",
    daysAfter,
    windowDays,
    beforeStart: addDays(appliedDate, -windowDays),
    beforeEnd: addDays(appliedDate, -1),
    afterStart: addDays(appliedDate, 1),
    afterEnd: addDays(appliedDate, windowDays),
  };
}

export interface Judgement {
  verdict: EffectVerdict;
  controlRatio: number | null;
  adjustedRatio: number | null;
  note: string;
}

/** 前後の表示回数(と、対照の前後の表示回数)から、判定する。 */
export function judgeEffect(input: { before: PeriodStats; after: PeriodStats; controlBefore: number; controlAfter: number }): Judgement {
  const { before, after } = input;
  const controlRatio = input.controlBefore > 0 && input.controlAfter > 0 ? input.controlAfter / input.controlBefore : null;
  if (before.impressions + after.impressions < EFFECT_MIN_IMPRESSIONS) {
    return { verdict: "unclear", controlRatio, adjustedRatio: null, note: `前後の表示回数が合わせて${before.impressions + after.impressions}回(${EFFECT_MIN_IMPRESSIONS}回未満)と少なく、増減が偶然の範囲かどうか判断できません。` };
  }
  if (before.impressions === 0) {
    return { verdict: "improved", controlRatio, adjustedRatio: null, note: `反映前はほとんど表示されていなかった記事が、反映後に${after.impressions}回表示されました。` };
  }
  const raw = after.impressions / before.impressions;
  const adjustedRatio = raw / (controlRatio ?? 1);
  const compare = controlRatio !== null ? `サイト全体の増減(${controlRatio.toFixed(2)}倍)を除いた` : "";
  const text = `${compare}表示回数は${adjustedRatio.toFixed(2)}倍です(補正前${raw.toFixed(2)}倍)。`;
  if (adjustedRatio >= 1 + EFFECT_CHANGE_RATIO) return { verdict: "improved", controlRatio, adjustedRatio, note: `効果がありました。${text}` };
  if (adjustedRatio <= 1 - EFFECT_CHANGE_RATIO) return { verdict: "worse", controlRatio, adjustedRatio, note: `表示回数が減りました。${text}` };
  return { verdict: "flat", controlRatio, adjustedRatio, note: `大きな変化はありません。${text}` };
}

export async function controlImpressions(excludeArticleIds: string[], start: string, end: string): Promise<number> {
  const exclusion = excludeArticleIds.length > 0 ? Prisma.sql`AND "articleId" NOT IN (${Prisma.join(excludeArticleIds)})` : Prisma.empty;
  const rows = await prisma.$queryRaw<{ impressions: bigint | null }[]>`
    SELECT SUM("gscImpressions") AS impressions FROM "OpsMetricDaily"
    WHERE "articleId" IS NOT NULL ${exclusion} AND "date" >= ${start} AND "date" <= ${end}`;
  return Number(rows[0]?.impressions ?? 0);
}

/** 反映した編集を持つ(1件以上が「反映済み」の)すべてのプランの、編集した記事と対象の記事。対照から外す。 */
export async function touchedArticleIds(): Promise<string[]> {
  const plans = await prisma.opsGrowthPlan.findMany({ select: { articleId: true, plan: true } });
  const ids = new Set<string>();
  for (const p of plans) {
    const plan = p.plan as unknown as GrowthPlan;
    if (!plan.ops?.some((o) => o.state === "applied")) continue;
    ids.add(p.articleId);
    for (const o of plan.ops) if (o.state === "applied") ids.add(o.articleId);
  }
  return [...ids];
}

/** 同じ期間に、タイトル・メタの最適化(自動・承認)で変更していないか。 */
export async function findConfounder(articleId: string, start: string, end: string): Promise<string | null> {
  const from = new Date(`${start}T00:00:00+09:00`);
  const to = new Date(`${addDays(end, 1)}T00:00:00+09:00`);
  const hit = await prisma.opsProposal.findFirst({ where: { articleId, appliedAt: { gte: from, lt: to } }, select: { id: true } });
  return hit ? "同じ期間に、タイトル・メタの最適化による変更も行われているため、どちらの効果かは切り分けられません。" : null;
}

const WAITING_NOTE = (days: number) => `反映から${days}日です。あと${EFFECT_MIN_DAYS - days}日ほどで、途中経過を出します。`;

/**
 * 1つのプランの効果を測る。反映した編集が無いプランは null。
 * ctx: 取り込み済みの最新・最古の日付と、対照から外す記事(いずれも呼び出し側で1回だけ求めて使い回す)。
 */
export async function measurePlan(
  plan: { articleId: string; plan: GrowthPlan },
  ctx: { latest: string | null; earliest: string | null; touched: string[] }
): Promise<EffectResult | null> {
  const appliedDate = appliedDateOf(plan.plan);
  if (!appliedDate) return null;
  const base: EffectResult = { state: "waiting", daysAfter: 0, windowDays: 0, beforeStart: "", beforeEnd: "", afterStart: "", afterEnd: "", appliedDate, before: null, after: null, controlRatio: null, adjustedRatio: null, verdict: null, note: "", confounded: null };
  if (!ctx.latest) return { ...base, note: "まだ実績のデータが取り込まれていません。" };
  const windows = effectWindows(appliedDate, ctx.latest, ctx.earliest);
  if (windows.state === "waiting") return { ...base, ...windows, note: WAITING_NOTE(windows.daysAfter) };
  if (windows.state === "unavailable") return { ...base, ...windows, note: "反映前の実績のデータが足りないため(取り込みを始めた直後の反映)、測定できません。" };

  const [before, after, controlBefore, controlAfter, confounded] = await Promise.all([
    windowStats(plan.articleId, windows.beforeStart, windows.beforeEnd),
    windowStats(plan.articleId, windows.afterStart, windows.afterEnd),
    controlImpressions(ctx.touched, windows.beforeStart, windows.beforeEnd),
    controlImpressions(ctx.touched, windows.afterStart, windows.afterEnd),
    findConfounder(plan.articleId, windows.beforeStart, windows.afterEnd),
  ]);
  const judged = judgeEffect({ before, after, controlBefore, controlAfter });
  const interim = windows.state === "interim" ? `【途中経過・反映後${windows.windowDays}日間で比較】` : "";
  return {
    ...base,
    ...windows,
    before: { impressions: before.impressions, clicks: before.clicks, position: before.position },
    after: { impressions: after.impressions, clicks: after.clicks, position: after.position },
    controlRatio: judged.controlRatio,
    adjustedRatio: judged.adjustedRatio,
    verdict: judged.verdict,
    note: `${interim}${judged.note}`,
    confounded,
  };
}

export async function loadEffectContext(): Promise<{ latest: string | null; earliest: string | null; touched: string[] }> {
  const [latest, earliest, touched] = await Promise.all([
    latestDataDate(),
    prisma.opsMetricDaily.aggregate({ _min: { date: true } }).then((r) => r._min.date ?? null),
    touchedArticleIds(),
  ]);
  return { latest, earliest, touched };
}

export interface EffectSummary {
  /** 比べられた(途中経過・確定)プランの数 */
  measured: number;
  improved: number;
  flat: number;
  worse: number;
  unclear: number;
  waiting: number;
}

export function summarizeEffects(effects: (EffectResult | null)[]): EffectSummary {
  const s: EffectSummary = { measured: 0, improved: 0, flat: 0, worse: 0, unclear: 0, waiting: 0 };
  for (const e of effects) {
    if (!e) continue;
    if (e.state === "waiting" || e.state === "unavailable") {
      s.waiting++;
      continue;
    }
    s.measured++;
    if (e.verdict) s[e.verdict]++;
  }
  return s;
}

/** 効果が確定した(反映後28日たった)プランで、まだ知らせていないもの。 */
export async function findFinalEffects(): Promise<{ planId: string; title: string; slug: string; effect: EffectResult }[]> {
  // 反映待ちの編集が残っているプラン(status=open)でも、一部を反映していれば測る
  const plans = await prisma.opsGrowthPlan.findMany({ where: { status: { not: "dismissed" } }, include: { article: { select: { title: true, slug: true } } }, orderBy: { createdAt: "asc" } });
  const ctx = await loadEffectContext();
  const out: { planId: string; title: string; slug: string; effect: EffectResult }[] = [];
  for (const p of plans) {
    const effect = await measurePlan({ articleId: p.articleId, plan: p.plan as unknown as GrowthPlan }, ctx);
    if (effect?.state === "final") out.push({ planId: p.id, title: p.article.title, slug: p.article.slug, effect });
  }
  return out;
}
