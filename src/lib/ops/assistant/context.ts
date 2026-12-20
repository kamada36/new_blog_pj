import { prisma } from "@/lib/prisma";
import { contentPath } from "@/lib/slug";
import { addDays, jstTodayKey } from "../dates";
import { loadOptimizeOverview } from "../optimize/overview";
import { MODE_LABEL } from "../optimize/settings";
import { loadNearMissQueries, loadOpsReport, type Totals } from "../report";
import { PLATFORM_LABEL, loadSocialReport } from "../social/report";
import { COLLECT_KIND } from "../collect";

// 運用アシスタント(チャット・Discordの /ask)に渡す「いまの状況」の要約。質問のたびに、最新の数字から作り直す。
// AIはこの文章に書かれた数字だけを根拠に答える。長くなりすぎないよう、上位だけを載せる。

const MAX_CHARS = 9000;

const pct = (current: number, previous: number): string => (previous === 0 ? "–" : `${current >= previous ? "+" : ""}${Math.round(((current - previous) / previous) * 100)}%`);
const ctrText = (t: Totals): string => (t.impressions > 0 ? `${((t.clicks / t.impressions) * 100).toFixed(1)}%` : "–");
const posText = (p: number | null): string => (p === null ? "–" : `${p.toFixed(1)}位`);

export async function buildAssistantContext(now: Date = new Date()): Promise<string> {
  const today = jstTodayKey(now);
  const [report, social, optimize, lastRun] = await Promise.all([
    loadOpsReport({ articleLimit: 30, queryLimit: 15 }),
    loadSocialReport(now, 5),
    loadOptimizeOverview(now, 15),
    prisma.opsRun.findFirst({ where: { kind: COLLECT_KIND }, orderBy: { startedAt: "desc" }, select: { status: true, startedAt: true, errorMessage: true } }),
  ]);
  const lines: string[] = [];
  lines.push(`今日: ${today}(日本時間)`);
  if (!report.latest || !report.currentRange) {
    lines.push("取り込み済みの検索・閲覧データは、まだありません。");
  } else {
    const { current: c, previous: p } = report.site;
    lines.push(`データ: 最新 ${report.latest}。比べている期間: 直近28日(${report.currentRange.start}〜${report.currentRange.end})と、その前の28日`);
    lines.push(
      `サイト全体(直近28日 / 前の28日): クリック ${c.clicks}/${p.clicks}(${pct(c.clicks, p.clicks)}) 表示 ${c.impressions}/${p.impressions}(${pct(c.impressions, p.impressions)}) CTR ${ctrText(c)}/${ctrText(p)} 平均順位 ${posText(c.position)}/${posText(p.position)} 閲覧 ${c.views}/${p.views}(${pct(c.views, p.views)}) セッション ${c.sessions}/${p.sessions}`
    );
    if (report.traffic.length) lines.push(`流入元(セッション。直近/前): ${report.traffic.map((t) => `${t.label} ${t.sessions}/${t.previous}`).join("、")}`);

    const top = [...report.articles].sort((a, b) => b.current.clicks - a.current.clicks || b.current.views - a.current.views).slice(0, 12);
    if (top.length) {
      lines.push("記事(クリック・閲覧の多い順。直近28日 / 前の28日):");
      for (const a of top) {
        lines.push(`- 「${a.title}」${contentPath(a.slug)} クリック ${a.current.clicks}/${a.previous.clicks} 表示 ${a.current.impressions}/${a.previous.impressions} CTR ${ctrText(a.current)} 順位 ${posText(a.current.position)} 閲覧 ${a.current.views}/${a.previous.views}`);
      }
    }
    if (report.queries.length) {
      lines.push("検索クエリ(表示の多い順): " + report.queries.slice(0, 10).map((q) => `「${q.query}」表示${q.impressions}・クリック${q.clicks}・${posText(q.position)}`).join(" / "));
    }
    const near = await loadNearMissQueries({ start: addDays(report.latest, -27), end: report.latest }, 6);
    if (near.length) lines.push("惜しいクエリ(5〜20位): " + near.map((q) => `「${q.query}」${q.position.toFixed(1)}位・表示${q.impressions}(記事「${q.title}」)`).join(" / "));
  }

  if (social.hasData) {
    lines.push("SNS(直近7日の投稿数・閲覧・反応 / フォロワー): " + social.platforms.map((s) => `${PLATFORM_LABEL[s.platform]} 投稿${s.posts7}・閲覧${s.views7}・反応${s.engagement7}${s.followers === null ? "" : `・フォロワー${s.followers}`}`).join(" / "));
    if (social.reels) {
      const r = social.reels;
      lines.push(`Instagramリール(28日): ${r.count28}本・1本あたり閲覧${r.avgViews28}${r.feedAvgViews28 === null ? "" : `(フィード1投稿あたり${r.feedAvgViews28})`}${r.avgWatchSec === null ? "" : `・平均視聴${r.avgWatchSec}秒(${r.watchRatePercent}%)`}`);
    }
    if (social.topPosts.length) lines.push("閲覧の多いSNS投稿(28日): " + social.topPosts.slice(0, 3).map((r) => `${PLATFORM_LABEL[r.platform]}「${r.title}」閲覧${r.views}`).join(" / "));
  }

  const s = optimize.settings;
  lines.push(`運用の設定: 一時停止=${s.paused ? "はい" : "いいえ"} / タイトル・メタの最適化=${MODE_LABEL[s.mode]} / 直近7日の案の上限=${s.weeklyCap}件(使用${optimize.usedThisWeek}件)${s.mode === "shadow" ? ` / シャドー${optimize.shadowDay}日目` : ""}`);
  if (optimize.proposals.length) {
    lines.push("タイトル・メタの案(新しい順。id=操作に使う識別子):");
    for (const p of optimize.proposals.slice(0, 10)) {
      const eval_ = p.evaluation?.verdict ? ` 評価=${p.evaluation.verdict}` : "";
      lines.push(`- id=${p.id} 状態=${p.status}${eval_} 記事「${p.title}」 新タイトル「${p.changesTitle ? p.afterMetaTitle : "(変更なし)"}」`);
    }
  }
  if (lastRun) lines.push(`直近の取り込み: ${lastRun.startedAt.toISOString().slice(0, 16).replace("T", " ")}(UTC) ${lastRun.status}${lastRun.errorMessage ? ` ${lastRun.errorMessage}` : ""}`);

  const text = lines.join("\n");
  return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}\n(以下省略)` : text;
}
