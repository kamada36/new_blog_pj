import { contentPath } from "@/lib/slug";
import type { NearMissQuery, OpsReport, Totals } from "../report";
import { MODE_LABEL } from "../optimize/settings";
import type { OptimizeOverview } from "../optimize/overview";
import { engagementOf, PLATFORM_LABEL, type ReelSummary, type SocialReport } from "../social/report";

// Discordに送るメッセージの組み立て(純粋な関数。送信はしない)。
// Discordの制限: 埋め込み(embed)は1メッセージ10個まで・全体で6000文字まで、タイトル256・説明4096・項目25個(名前256・値1024)。

export interface DiscordEmbed {
  title?: string;
  url?: string;
  description?: string;
  color?: number;
  fields?: { name: string; value: string; inline?: boolean }[];
  footer?: { text: string };
}

export interface DiscordMessage {
  content?: string;
  embeds?: DiscordEmbed[];
  /** ボタン(今は、URLを開くリンクボタンだけ) */
  components?: unknown[];
  /** 64 = 本人にだけ見える / 4096 = 通知音を鳴らさない */
  flags?: number;
  /** メンション(@名前)による呼び出しを無効にする */
  allowed_mentions?: { parse: string[] };
}

export const FLAG_EPHEMERAL = 64;
export const FLAG_SILENT = 4096;

const COLOR_INFO = 0x3b82f6;
const COLOR_WARN = 0xe74c3c;
const COLOR_OK = 0x16a34a;

export function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
}

const SPARK = "▁▂▃▄▅▆▇█";

/** 数字の並びを、1行の簡易グラフ(▁▂▃▄▅▆▇█)にする。すべて0なら、一番低い目盛りで並べる。 */
export function sparkline(values: number[]): string {
  const max = Math.max(0, ...values);
  if (max === 0) return SPARK[0].repeat(values.length);
  return values.map((v) => SPARK[Math.min(SPARK.length - 1, Math.round((v / max) * (SPARK.length - 1)))]).join("");
}

/** 増減の表示(🟢良い / 🔴悪い)。前の期間が0のとき、順位が取れないときは、比率を出さない。 */
export function formatDelta(current: number | null, previous: number | null, options: { lowerIsBetter?: boolean; unit?: "%" | "位" } = {}): string {
  const unit = options.unit ?? "%";
  if (current === null || previous === null || (unit === "%" && previous === 0)) return "–";
  const diff = unit === "%" ? ((current - previous) / previous) * 100 : current - previous;
  if (Math.abs(diff) < (unit === "%" ? 0.5 : 0.05)) return "±0";
  const good = options.lowerIsBetter ? diff < 0 : diff > 0;
  const value = unit === "%" ? Math.round(diff) : diff.toFixed(1);
  return `${good ? "🟢" : "🔴"} ${diff > 0 ? "+" : ""}${value}${unit}`;
}

function ctr(totals: Totals): number | null {
  return totals.impressions > 0 ? (totals.clicks / totals.impressions) * 100 : null;
}

function md(date: string): string {
  const [, m, d] = date.split("-");
  return `${Number(m)}/${Number(d)}`;
}

function adminLink(siteUrl: string, label: string): unknown[] {
  return [{ type: 1, components: [{ type: 2, style: 5, label, url: `${siteUrl}/admin/ops/` }] }];
}

/** 全体が上限に収まるよう、長すぎる項目を切り詰める(送信が丸ごと失敗するのを防ぐ安全装置)。 */
export function enforceLimits(message: DiscordMessage): DiscordMessage {
  const embeds = (message.embeds ?? []).slice(0, 10).map((embed) => ({
    ...embed,
    title: embed.title ? clip(embed.title, 256) : undefined,
    description: embed.description ? clip(embed.description, 4096) : undefined,
    footer: embed.footer ? { text: clip(embed.footer.text, 2048) } : undefined,
    fields: embed.fields?.slice(0, 25).map((f) => ({ ...f, name: clip(f.name, 256) || "-", value: clip(f.value, 1024) || "-" })),
  }));
  // 全体の文字数(6000)を超えるときは、後ろの埋め込みの説明から削る
  const size = () => embeds.reduce((sum, e) => sum + [...(e.title ?? "")].length + [...(e.description ?? "")].length + [...(e.footer?.text ?? "")].length + (e.fields ?? []).reduce((s, f) => s + [...f.name].length + [...f.value].length, 0), 0);
  for (let i = embeds.length - 1; i >= 0 && size() > 5800; i--) {
    embeds[i].fields = undefined;
    if (size() > 5800 && embeds[i].description) embeds[i].description = clip(embeds[i].description!, 300);
  }
  return { ...message, content: message.content ? clip(message.content, 2000) : undefined, embeds, allowed_mentions: { parse: [] } };
}

// ─── 週次レポート ───────────────────────────────────────────────────────────

export interface WeeklyReportInput {
  /** 直近7日を、その前の7日と比べた集計(loadOpsReport({ windowDays: 7 })) */
  report: OpsReport;
  /** 惜しいクエリ(直近28日の実績から) */
  nearMiss: NearMissQuery[];
  siteUrl: string;
  paused: boolean;
  /** SNSの反応(無い・取り込み前なら null か、hasData が false) */
  social?: SocialReport | null;
  /** タイトル・メタの最適化の状況(段階4)。案がまだ無ければ出さない */
  optimize?: OptimizeOverview | null;
}

const MIN_CLICKS_FOR_MOVER = 3;

function articleLink(siteUrl: string, title: string, slug: string): string {
  return `[${clip(title, 36)}](${siteUrl}${contentPath(slug)})`;
}

export function buildWeeklyReport(input: WeeklyReportInput): DiscordMessage {
  const { report, nearMiss, siteUrl, paused, social, optimize } = input;
  const { current, previous } = report.site;
  const range = report.currentRange;
  const title = range ? `📊 週次レポート(${md(range.start)}〜${md(range.end)})` : "📊 週次レポート";

  const summary: DiscordEmbed = {
    title,
    color: COLOR_INFO,
    description: [
      `検索クリック **${current.clicks.toLocaleString()}**(前週比 ${formatDelta(current.clicks, previous.clicks)})`,
      `日別 ${sparkline(report.daily.map((d) => d.clicks))}`,
      `閲覧数 **${current.views.toLocaleString()}**(前週比 ${formatDelta(current.views, previous.views)})`,
      `日別 ${sparkline(report.daily.map((d) => d.views))}`,
    ].join("\n"),
    fields: [
      { name: "表示回数", value: `${current.impressions.toLocaleString()}\n${formatDelta(current.impressions, previous.impressions)}`, inline: true },
      { name: "CTR", value: `${ctr(current) === null ? "–" : `${ctr(current)!.toFixed(1)}%`}\n${formatDelta(ctr(current), ctr(previous))}`, inline: true },
      {
        name: "平均順位",
        value: `${current.position === null ? "–" : current.position.toFixed(1)}\n${formatDelta(current.position, previous.position, { lowerIsBetter: true, unit: "位" })}`,
        inline: true,
      },
      { name: "セッション", value: `${current.sessions.toLocaleString()}\n${formatDelta(current.sessions, previous.sessions)}`, inline: true },
    ],
  };

  // 動きのあった記事(クリックの増減。少数のクリックでの増減は偶然の揺れが大きいので、一定以上のものだけ)
  const movers = report.articles
    .map((a) => ({ a, diff: a.current.clicks - a.previous.clicks }))
    .filter(({ a }) => Math.max(a.current.clicks, a.previous.clicks) >= MIN_CLICKS_FOR_MOVER);
  const up = movers.filter((m) => m.diff > 0).sort((x, y) => y.diff - x.diff).slice(0, 3);
  const down = movers.filter((m) => m.diff < 0).sort((x, y) => x.diff - y.diff).slice(0, 3);
  const line = ({ a }: { a: (typeof movers)[number]["a"] }) => `• ${articleLink(siteUrl, a.title, a.slug)} ${a.previous.clicks}→${a.current.clicks}`;

  const highlights: DiscordEmbed = {
    title: "🔎 注目の記事",
    color: COLOR_INFO,
    fields: [
      { name: "📈 クリックが増えた記事", value: up.length ? up.map(line).join("\n") : "該当なし" },
      { name: "📉 クリックが減った記事", value: down.length ? down.map(line).join("\n") : "該当なし" },
      {
        name: "💡 惜しいクエリ(順位5〜20位・直近28日)",
        value: nearMiss.length
          ? nearMiss
              .map((q) => `• 「${clip(q.query, 24)}」${q.position.toFixed(1)}位・表示${q.impressions} ─ ${articleLink(siteUrl, q.title, q.slug)}`)
              .join("\n")
          : "該当なし",
      },
    ],
  };

  const socialEmbed: DiscordEmbed | null = social?.hasData ? buildSocialEmbed(social, siteUrl) : null;
  const optimizeEmbed: DiscordEmbed | null = optimize && optimize.proposals.length > 0 ? buildOptimizeEmbed(optimize, siteUrl) : null;

  const traffic: DiscordEmbed = {
    title: "🚪 流入元(GA4のセッション)",
    color: COLOR_INFO,
    description: report.traffic.length
      ? report.traffic.slice(0, 6).map((g) => `• ${g.label} **${g.sessions.toLocaleString()}**(前週比 ${formatDelta(g.sessions, g.previous)})`).join("\n")
      : "GA4のデータがまだありません。",
    footer: {
      text: `最新データ: ${report.latest ?? "なし"} / 自動変更: ${paused ? "一時停止中" : "なし(この段階は通知のみ)"}`,
    },
  };

  return enforceLimits({ embeds: [summary, highlights, ...(socialEmbed ? [socialEmbed] : []), ...(optimizeEmbed ? [optimizeEmbed] : []), traffic], components: adminLink(siteUrl, "管理画面で詳しく見る"), flags: FLAG_SILENT });
}

/** リールの1行: 本数・1本あたりの閲覧(フィードの1投稿あたりと比べる)・平均視聴時間。 */
export function reelLine(reels: ReelSummary): string {
  const feed = reels.feedAvgViews28 === null ? "" : `(フィード1投稿あたり ${reels.feedAvgViews28.toLocaleString()})`;
  const watch = reels.avgWatchSec === null ? "" : `・平均視聴 ${reels.avgWatchSec}秒(${reels.watchRatePercent}%)`;
  return `• 🎞 **リール** 投稿${reels.count7}件(28日で${reels.count28}件)・1本あたり閲覧 ${reels.avgViews28.toLocaleString()}${feed}${watch}`;
}

/** SNS(Instagram・Threads・X)の、直近7日の投稿数・反応と、閲覧の多い投稿。 */
export function buildSocialEmbed(social: SocialReport, siteUrl: string): DiscordEmbed {
  const lines = social.platforms.map((p) => {
    const label = PLATFORM_LABEL[p.platform];
    const followers = p.followers === null ? "" : ` / フォロワー ${p.followers.toLocaleString()}${p.followersDelta7 === null ? "" : `(前週比 ${p.followersDelta7 > 0 ? "🟢 +" : p.followersDelta7 < 0 ? "🔴 " : "±"}${p.followersDelta7})`}`;
    return `• **${label}** 投稿${p.posts7}件(28日で${p.posts28}件)・閲覧 ${p.views7.toLocaleString()}・反応 ${p.engagement7.toLocaleString()}${followers}`;
  });
  if (social.reels) lines.push(reelLine(social.reels));
  const best = social.topPosts[0];
  const fields = best
    ? [
        {
          name: "👑 閲覧が多い投稿(28日)",
          value: social.topPosts
            .slice(0, 3)
            .map((r) => `• ${PLATFORM_LABEL[r.platform]} ${r.slug ? `[${clip(r.title, 28)}](${siteUrl}${contentPath(r.slug)})` : clip(r.title, 28)} 閲覧 ${r.views.toLocaleString()}・反応 ${engagementOf(r)}`)
            .join("\n"),
        },
      ]
    : undefined;
  return { title: "📣 SNSの反応", color: COLOR_INFO, description: lines.join("\n") || "データがありません。", fields };
}

/** タイトル・メタの最適化: 動作モード・直近7日の動き・承認待ち(シャドー)の案。 */
export function buildOptimizeEmbed(optimize: OptimizeOverview, siteUrl: string): DiscordEmbed {
  const { settings, week } = optimize;
  const lines = [`動作: **${MODE_LABEL[settings.mode]}**${settings.mode === "shadow" ? `(${optimize.shadowDay}日目・2週間が目安)` : ""}${settings.paused ? " ⏸ 一時停止中" : ""}`];
  lines.push(`直近7日: 案${week.created}件 / 変更${week.applied}件 / 承認待ち${week.pending}件 / シャドー${week.shadow}件`);
  if (week.evaluated > 0) lines.push(`評価: ${week.evaluated}件(改善${week.improved}・悪化${week.worse}・元に戻した${week.reverted})`);
  const waiting = optimize.proposals.filter((p) => p.status === "pending" || p.status === "shadow").slice(0, 3);
  const fields = waiting.length
    ? [
        {
          name: settings.mode === "shadow" ? "📝 シャドーの案(変更はしていません)" : "📝 承認待ちの案",
          value: waiting.map((p) => `• ${articleLink(siteUrl, p.title, p.slug)}\n　「${clip(p.beforeMetaTitle || p.title, 24)}」→「${clip(p.changesTitle ? p.afterMetaTitle : p.beforeMetaTitle || p.title, 24)}」${p.changesDescription ? "+説明文" : ""}`).join("\n"),
        },
      ]
    : undefined;
  return { title: "🛠 タイトル・メタの最適化", color: COLOR_INFO, description: lines.join("\n"), fields };
}

/** データがまだ無いときの、週次レポートの代わりのメッセージ。 */
export function buildNoDataReport(siteUrl: string): DiscordMessage {
  return enforceLimits({
    embeds: [{ title: "📊 週次レポート", color: COLOR_WARN, description: "取り込み済みのデータがありません。管理画面の「運用」から、数字を取り込んでください。" }],
    components: adminLink(siteUrl, "管理画面を開く"),
    flags: FLAG_SILENT,
  });
}

// ─── アラート・状態・テスト ─────────────────────────────────────────────────

export function buildAlert(title: string, description: string, siteUrl: string): DiscordMessage {
  return enforceLimits({ embeds: [{ title: `⚠️ ${title}`, description, color: COLOR_WARN }], components: adminLink(siteUrl, "管理画面を開く") });
}

export function buildTestMessage(siteUrl: string): DiscordMessage {
  return enforceLimits({
    embeds: [{ title: "✅ テスト送信", description: "ブログ運用ボットからの、テストメッセージです。このメッセージが見えていれば、投稿の設定は正しく動いています。", color: COLOR_OK }],
    components: adminLink(siteUrl, "管理画面を開く"),
    flags: FLAG_SILENT,
  });
}

export interface StatusInput {
  latest: string | null;
  paused: boolean;
  lastRun: { startedAt: Date; status: string; trigger: string; errorMessage: string | null } | null;
  gscConfigured: boolean;
  ga4Configured: boolean;
  siteUrl: string;
  now: Date;
}

const RUN_STATUS: Record<string, string> = { running: "実行中", done: "完了", error: "失敗" };

function jstDateTime(date: Date): string {
  return new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(date);
}

export function buildStatus(input: StatusInput): DiscordMessage {
  const lines = [
    `**最新のデータ**: ${input.latest ?? "なし"}`,
    `**直近の取り込み**: ${input.lastRun ? `${jstDateTime(input.lastRun.startedAt)}(${input.lastRun.trigger === "manual" ? "手動" : "自動"}・${RUN_STATUS[input.lastRun.status] ?? input.lastRun.status})` : "まだありません"}`,
    ...(input.lastRun?.errorMessage ? [`**直近のエラー**: ${clip(input.lastRun.errorMessage, 300)}`] : []),
    `**Search Console**: ${input.gscConfigured ? "設定あり" : "未設定"} / **GA4**: ${input.ga4Configured ? "設定あり" : "未設定"}`,
    `**自動の変更**: ${input.paused ? "⏸ 一時停止中(/resume で再開)" : "▶ 有効(この段階では、自動で変更する機能はまだありません)"}`,
  ];
  return enforceLimits({ embeds: [{ title: "運用の状態", description: lines.join("\n"), color: input.paused ? COLOR_WARN : COLOR_INFO }], components: adminLink(input.siteUrl, "管理画面を開く"), flags: FLAG_EPHEMERAL });
}

export const HELP_MESSAGE: DiscordMessage = enforceLimits({
  embeds: [
    {
      title: "使えるコマンド",
      description: [
        "`/status` 運用の状態(最新データ・直近の取り込み・一時停止)",
        "`/report` 直近7日のレポートを、この場で表示",
        "`/pause` 自動の変更・投稿を一時停止(数字の取り込みと通知は続きます)",
        "`/resume` 一時停止を解除",
        "`/ask` 運用の数字について質問(例: 先週より検索クリックが減った記事は?)。操作が必要なときは、管理画面のチャットを案内します",
        "`/mode` タイトル・メタの最適化の動作(シャドー / 承認制 / 自動)を表示・切り替え",
        "承認待ちの案は、承認のチャンネルに、ボタンつきで届きます",
      ].join("\n"),
      color: COLOR_INFO,
    },
  ],
  flags: FLAG_EPHEMERAL,
});
