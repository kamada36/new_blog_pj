import Link from "next/link";
import { readGscCredentials } from "@/lib/seo/gsc";
import { readGa4PropertyId } from "@/lib/ops/sources";
import { hasActiveRun, type CollectResult } from "@/lib/ops/collect";
import { loadOpsReport, loadRecentRuns, WINDOW_DAYS, type Totals } from "@/lib/ops/report";
import { contentPath } from "@/lib/slug";
import { engagementOf, loadSocialReport, PLATFORM_LABEL } from "@/lib/ops/social/report";
import { BarChart } from "@/components/admin/BarChart";
import { describeDiscordConfig, readDiscordConfig } from "@/lib/ops/discord/config";
import { loadOptimizeOverview, type ProposalRow } from "@/lib/ops/optimize/overview";
import { DiscordPanel } from "./DiscordPanel";
import { loadGrowthOverview, type GrowthRow } from "@/lib/ops/growth/overview";
import { GrowthPanel, type GrowthEffectItem, type GrowthItem } from "./GrowthPanel";
import { OptimizePanel, type ProposalItem } from "./OptimizePanel";
import { ReelSection } from "./ReelSection";
import { RunPanel } from "./RunPanel";

// 運用: Search Console・GA4の数字を毎日取り込み、直近28日を、その前の28日と比べて見せる。
// 検索順位・表示回数・クリックはSearch Console、閲覧数・流入元はGA4の数字。自動の改善(段階2以降)の土台になるデータ。

const CARD_CLASS = "rounded-2xl border border-border bg-surface p-5";
const TH = "px-3 py-2 text-left text-[11px] font-semibold text-foreground-muted";
const TD = "px-3 py-2 align-top text-xs";

const STATUS_LABEL: Record<string, string> = { ok: "取得できました", empty: "0件", skipped: "未設定", error: "エラー" };
const RUN_STATUS_LABEL: Record<string, string> = { running: "実行中", done: "完了", error: "失敗" };

function formatDateTime(date: Date): string {
  return new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(date);
}

/** 増減の表示。lowerIsBetter は順位(小さいほど良い)。前の期間が0のときは比率を出さない。 */
function Delta({ current, previous, lowerIsBetter = false, unit = "%" }: { current: number | null; previous: number | null; lowerIsBetter?: boolean; unit?: "%" | "位" }) {
  if (current === null || previous === null || (unit === "%" && previous === 0)) return <span className="text-foreground-muted">–</span>;
  const diff = unit === "%" ? ((current - previous) / previous) * 100 : current - previous;
  if (Math.abs(diff) < (unit === "%" ? 0.5 : 0.05)) return <span className="text-foreground-muted">±0</span>;
  const good = lowerIsBetter ? diff < 0 : diff > 0;
  const text = `${diff > 0 ? "+" : ""}${unit === "%" ? Math.round(diff) : diff.toFixed(1)}${unit}`;
  return <span className={good ? "text-green-700" : "text-red-600"}>{text}</span>;
}

function ctr(totals: Totals): number | null {
  return totals.impressions > 0 ? (totals.clicks / totals.impressions) * 100 : null;
}

function formatPosition(position: number | null): string {
  return position === null ? "–" : position.toFixed(1);
}

const VERDICT_LABEL: Record<string, string> = { improved: "改善", neutral: "変化なし", worse: "悪化", inconclusive: "判定できず(表示回数が少ない)" };

/** 評価の結果を、1行の文章にする(変更前後のCTR・順位つき)。 */
function evaluationText(e: ProposalRow["evaluation"]): string | null {
  if (!e?.verdict) return null;
  const pct = (v: { ctr: number } | undefined) => (v ? `${(v.ctr * 100).toFixed(1)}%` : "–");
  const detail = e.before && e.after ? `(CTR ${pct(e.before)} → ${pct(e.after)}・順位 ${formatPosition(e.before.position)} → ${formatPosition(e.after.position)})` : "";
  return `評価: ${VERDICT_LABEL[e.verdict] ?? e.verdict}${detail}${e.note ? ` ※${e.note}` : ""}`;
}

function statsText(s: { impressions: number; clicks: number; position: number | null }): string {
  return `表示${s.impressions}回・クリック${s.clicks}回・${s.position !== null ? `平均${s.position.toFixed(1)}位` : "順位なし"}`;
}

function toEffectItem(e: NonNullable<GrowthRow["effect"]>): GrowthEffectItem {
  return {
    state: e.state,
    verdict: e.verdict,
    appliedDate: e.appliedDate,
    before: e.before ? statsText(e.before) : null,
    after: e.after ? statsText(e.after) : null,
    period: e.windowDays > 0 ? `(前後${e.windowDays}日ずつ: ${e.beforeStart}〜${e.beforeEnd} と ${e.afterStart}〜${e.afterEnd})` : null,
    note: e.note,
    confounded: e.confounded,
  };
}

function toGrowthItem(r: GrowthRow): GrowthItem {
  return {
    id: r.id,
    title: r.title,
    path: contentPath(r.slug),
    editPath: `/admin/articles/${r.articleId}`,
    kind: r.kind,
    status: r.status,
    createdAt: formatDateTime(r.createdAt),
    summary: r.plan.summary,
    baseline: statsText(r.baseline),
    current: r.current ? statsText(r.current) : null,
    queries: r.baseline.queries.slice(0, 4).map((q) => q.query),
    effect: r.effect ? toEffectItem(r.effect) : null,
    ops: r.plan.ops.map((o) => ({
      id: o.id,
      type: o.type,
      state: o.state,
      articleTitle: o.articleTitle,
      articlePath: contentPath(o.articleSlug),
      articleEditPath: `/admin/articles/${o.articleId}`,
      markdown: o.markdown,
      anchor: o.anchor,
      context: o.context,
      targetTitle: o.targetTitle,
      reason: o.reason,
      note: o.note,
    })),
  };
}

function toProposalItem(p: ProposalRow): ProposalItem {
  return {
    id: p.id,
    title: p.title,
    path: contentPath(p.slug),
    status: p.status,
    changesTitle: p.changesTitle,
    changesDescription: p.changesDescription,
    beforeTitle: p.beforeMetaTitle || `${p.title}(記事タイトル)`,
    afterTitle: p.afterMetaTitle,
    beforeDescription: p.beforeMetaDescription,
    afterDescription: p.afterMetaDescription,
    createdAt: formatDateTime(p.createdAt),
    appliedAt: p.appliedAt ? formatDateTime(p.appliedAt) : null,
    evaluateAfter: p.evaluateAfter,
    opportunity: p.opportunity,
    queries: p.queries.map((q) => `${q.query}(${q.position.toFixed(1)}位)`),
    evaluation: evaluationText(p.evaluation),
  };
}

export default async function AdminOpsPage() {
  const [report, runs, running, social, optimize, growth] = await Promise.all([loadOpsReport(), loadRecentRuns(), hasActiveRun(), loadSocialReport(), loadOptimizeOverview(), loadGrowthOverview()]);
  const gscConfigured = readGscCredentials().credentials !== null;
  const ga4Configured = readGa4PropertyId() !== null;
  const discord = describeDiscordConfig(readDiscordConfig());
  const lastResult = runs.find((run) => run.status !== "running" && run.result)?.result as unknown as CollectResult | undefined;

  const { current, previous } = report.site;
  const cards = [
    { label: "検索クリック", value: current.clicks.toLocaleString(), delta: <Delta current={current.clicks} previous={previous.clicks} />, note: "Search Console" },
    { label: "検索表示回数", value: current.impressions.toLocaleString(), delta: <Delta current={current.impressions} previous={previous.impressions} />, note: "Search Console" },
    {
      label: "検索CTR",
      value: ctr(current) === null ? "–" : `${ctr(current)!.toFixed(1)}%`,
      delta: <Delta current={ctr(current)} previous={ctr(previous)} />,
      note: "クリック ÷ 表示回数",
    },
    {
      label: "平均掲載順位",
      value: formatPosition(current.position),
      delta: <Delta current={current.position} previous={previous.position} lowerIsBetter unit="位" />,
      note: "小さいほど上位",
    },
    { label: "閲覧数", value: current.views.toLocaleString(), delta: <Delta current={current.views} previous={previous.views} />, note: "GA4" },
    { label: "セッション", value: current.sessions.toLocaleString(), delta: <Delta current={current.sessions} previous={previous.sessions} />, note: "GA4" },
  ];

  return (
    <div>
      <div>
        <h1 className="font-display text-xl font-black">運用</h1>
        <p className="mt-1 text-xs text-foreground-muted">
          Search ConsoleとGA4の数字を、毎日(日本時間の午前8時)自動で取り込みます。直近{WINDOW_DAYS}日を、その前の{WINDOW_DAYS}日と比べています。
          Search Consoleは2〜3日遅れで確定するため、最新の数日は後から少し変わります。
        </p>
        <p className="mt-2 flex flex-wrap items-center gap-3 text-xs">
          <Link href="/admin/ops/chat/" className="font-semibold text-accent-dark hover:underline">
            💬 運用アシスタントに質問する
          </Link>
          {optimize.week.pending > 0 && (
            <a href="#optimize" className="rounded-full bg-amber-100 px-3 py-0.5 font-semibold text-amber-800">
              承認待ちの案 {optimize.week.pending}件
            </a>
          )}
        </p>
      </div>

      {/* 連携の状態と取り込み */}
      <section className={`mt-6 ${CARD_CLASS}`}>
        <h2 className="font-display text-sm font-bold">データの取り込み</h2>
        <ul className="mt-3 grid gap-2 text-xs sm:grid-cols-2">
          <li>
            <span className="font-semibold">Search Console:</span>{" "}
            {gscConfigured ? (lastResult ? STATUS_LABEL[lastResult.gsc.status] : "認証情報あり(まだ取り込んでいません)") : "認証情報が未設定です"}
            {lastResult?.gsc.reason && <span className="block text-foreground-muted">{lastResult.gsc.reason}</span>}
          </li>
          <li>
            <span className="font-semibold">GA4:</span>{" "}
            {ga4Configured && gscConfigured ? (lastResult ? STATUS_LABEL[lastResult.ga4.status] : "設定あり(まだ取り込んでいません)") : "GA4_PROPERTY_ID が未設定です"}
            {lastResult?.ga4.reason && <span className="block text-foreground-muted">{lastResult.ga4.reason}</span>}
          </li>
          <li>
            <span className="font-semibold">Instagram(投稿ごとの反応):</span>{" "}
            {lastResult?.instagram ? STATUS_LABEL[lastResult.instagram.status] : "まだ取り込んでいません(連携していなければ、取り込まれません)"}
            {lastResult?.instagram?.reason && <span className="block text-foreground-muted">{lastResult.instagram.reason}</span>}
          </li>
        </ul>
        <div className="mt-4">
          <RunPanel running={running} />
        </div>
        <p className="mt-2 text-[11px] text-foreground-muted">
          最新のデータ: {report.latest ?? "なし"}(日付はAPIが返した日付のまま。Search Consoleは米国太平洋時間、GA4はプロパティの時間帯です)。
          初回は「過去90日を取り込む」を押してください。
        </p>
      </section>

      {/* Discord連携 */}
      <section className={`mt-6 ${CARD_CLASS}`}>
        <h2 className="font-display text-sm font-bold">Discord連携</h2>
        <p className="mt-2 text-xs">
          投稿(週次レポート・アラート): <span className="font-semibold">{discord.posting ? "設定あり" : "未設定"}</span> / コマンド(/status など):{" "}
          <span className="font-semibold">{discord.commands ? "設定あり" : "未設定"}</span>
        </p>
        {discord.missing.length > 0 && (
          <p className="mt-1 text-[11px] text-foreground-muted">未設定の環境変数: {discord.missing.join(", ")}(設定の手順は docs/discord-setup.md)</p>
        )}
        <p className="mt-1 text-[11px] text-foreground-muted">週次レポートは、取り込みが終わった後に、週1回(月曜の朝)届きます。</p>
        <div className="mt-3">
          <DiscordPanel posting={discord.posting} commands={discord.commands} />
        </div>
      </section>

      {!report.latest ? (
        <p className={`mt-6 ${CARD_CLASS} text-sm text-foreground-muted`}>
          まだデータがありません。上の「過去90日を取り込む」を押すと、取り込みが始まります(設定の手順は docs/ops-setup.md)。
        </p>
      ) : (
        <>
          <div className="mt-6 grid grid-cols-2 gap-4 lg:grid-cols-6">
            {cards.map((card) => (
              <div key={card.label} className={CARD_CLASS}>
                <p className="text-xs font-semibold text-foreground-muted">{card.label}</p>
                <p className="mt-2 font-display text-2xl font-black">{card.value}</p>
                <p className="mt-1 text-[11px]">
                  前の{WINDOW_DAYS}日比 {card.delta}
                </p>
                <p className="text-[10px] text-foreground-muted">{card.note}</p>
              </div>
            ))}
          </div>
          <p className="mt-2 text-[11px] text-foreground-muted">
            期間: {report.currentRange?.start} 〜 {report.currentRange?.end}(比較: {report.previousRange?.start} 〜 {report.previousRange?.end})
          </p>

          <div className="mt-6 grid gap-4 lg:grid-cols-2">
            <section className={CARD_CLASS}>
              <h2 className="font-display text-sm font-bold">日別の検索クリック</h2>
              <div className="mt-4">
                <BarChart data={report.daily.map((d) => ({ key: d.date, value: d.clicks }))} lastLabel="(最新)" />
              </div>
            </section>
            <section className={CARD_CLASS}>
              <h2 className="font-display text-sm font-bold">日別の閲覧数(GA4)</h2>
              <div className="mt-4">
                <BarChart data={report.daily.map((d) => ({ key: d.date, value: d.views }))} lastLabel="(最新)" />
              </div>
            </section>
          </div>

          {/* 流入元 */}
          <section className={`mt-6 ${CARD_CLASS}`}>
            <h2 className="font-display text-sm font-bold">流入元(GA4のセッション)</h2>
            {report.traffic.length === 0 ? (
              <p className="mt-3 text-xs text-foreground-muted">GA4のデータがまだありません。</p>
            ) : (
              <table className="mt-3 w-full">
                <thead>
                  <tr>
                    <th className={TH}>流入元</th>
                    <th className={`${TH} text-right`}>セッション</th>
                    <th className={`${TH} text-right`}>前の{WINDOW_DAYS}日比</th>
                  </tr>
                </thead>
                <tbody>
                  {report.traffic.map((group) => (
                    <tr key={group.label} className="border-t border-border">
                      <td className={TD}>{group.label}</td>
                      <td className={`${TD} text-right`}>{group.sessions.toLocaleString()}</td>
                      <td className={`${TD} text-right`}>
                        <Delta current={group.sessions} previous={group.previous} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          {/* 記事 */}
          <section className="mt-6">
            <h2 className="font-display text-sm font-bold">記事別(直近{WINDOW_DAYS}日・クリックの多い順)</h2>
            <div className="mt-3 overflow-x-auto rounded-2xl border border-border bg-surface">
              <table className="w-full min-w-[820px]">
                <thead>
                  <tr>
                    <th className={TH}>記事</th>
                    <th className={`${TH} text-right`}>クリック</th>
                    <th className={`${TH} text-right`}>前期間比</th>
                    <th className={`${TH} text-right`}>表示回数</th>
                    <th className={`${TH} text-right`}>CTR</th>
                    <th className={`${TH} text-right`}>順位</th>
                    <th className={`${TH} text-right`}>順位の変化</th>
                    <th className={`${TH} text-right`}>閲覧数</th>
                    <th className={`${TH} text-right`}>前期間比</th>
                  </tr>
                </thead>
                <tbody>
                  {report.articles.map((row) => (
                    <tr key={row.articleId} className="border-t border-border">
                      <td className={`${TD} max-w-[320px]`}>
                        <Link href={contentPath(row.slug)} target="_blank" className="text-accent-dark hover:underline">
                          {row.title}
                        </Link>
                      </td>
                      <td className={`${TD} text-right`}>{row.current.clicks.toLocaleString()}</td>
                      <td className={`${TD} text-right`}>
                        <Delta current={row.current.clicks} previous={row.previous.clicks} />
                      </td>
                      <td className={`${TD} text-right`}>{row.current.impressions.toLocaleString()}</td>
                      <td className={`${TD} text-right`}>{ctr(row.current) === null ? "–" : `${ctr(row.current)!.toFixed(1)}%`}</td>
                      <td className={`${TD} text-right`}>{formatPosition(row.current.position)}</td>
                      <td className={`${TD} text-right`}>
                        <Delta current={row.current.position} previous={row.previous.position} lowerIsBetter unit="位" />
                      </td>
                      <td className={`${TD} text-right`}>{row.current.views.toLocaleString()}</td>
                      <td className={`${TD} text-right`}>
                        <Delta current={row.current.views} previous={row.previous.views} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* 検索クエリ */}
          <section className="mt-6">
            <h2 className="font-display text-sm font-bold">検索クエリ(サイト全体・直近{WINDOW_DAYS}日・表示回数の多い順)</h2>
            <div className="mt-3 overflow-x-auto rounded-2xl border border-border bg-surface">
              <table className="w-full min-w-[480px]">
                <thead>
                  <tr>
                    <th className={TH}>クエリ</th>
                    <th className={`${TH} text-right`}>表示回数</th>
                    <th className={`${TH} text-right`}>クリック</th>
                    <th className={`${TH} text-right`}>順位</th>
                  </tr>
                </thead>
                <tbody>
                  {report.queries.map((row) => (
                    <tr key={row.query} className="border-t border-border">
                      <td className={TD}>{row.query}</td>
                      <td className={`${TD} text-right`}>{row.impressions.toLocaleString()}</td>
                      <td className={`${TD} text-right`}>{row.clicks.toLocaleString()}</td>
                      <td className={`${TD} text-right`}>{formatPosition(row.position)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}

      {/* SNSの反応 */}
      <section className="mt-6">
        <h2 className="font-display text-sm font-bold">SNSの反応(投稿ごと・最新の累計)</h2>
        <p className="mt-1 text-[11px] text-foreground-muted">
          Instagramは、取り込みのたびにAPIで取得します(閲覧・リーチ・保存・シェアは、インサイトの権限が必要です)。
          X・Threadsは、スプレッドシートのGASが投稿結果を送ってきたものを表示します(設定は docs/sns-sync-setup.md)。
        </p>
        {!social.hasData ? (
          <p className={`mt-3 ${CARD_CLASS} text-sm text-foreground-muted`}>まだSNSのデータがありません。</p>
        ) : (
          <>
            <div className="mt-3 overflow-x-auto rounded-2xl border border-border bg-surface">
              <table className="w-full min-w-[640px]">
                <thead>
                  <tr>
                    <th className={TH}>SNS</th>
                    <th className={`${TH} text-right`}>投稿(7日 / 28日)</th>
                    <th className={`${TH} text-right`}>閲覧(7日)</th>
                    <th className={`${TH} text-right`}>反応(7日)</th>
                    <th className={`${TH} text-right`}>閲覧(28日)</th>
                    <th className={`${TH} text-right`}>フォロワー</th>
                  </tr>
                </thead>
                <tbody>
                  {social.platforms.map((p) => (
                    <tr key={p.platform} className="border-t border-border">
                      <td className={TD}>{PLATFORM_LABEL[p.platform]}</td>
                      <td className={`${TD} text-right`}>
                        {p.posts7} / {p.posts28}
                      </td>
                      <td className={`${TD} text-right`}>{p.views7.toLocaleString()}</td>
                      <td className={`${TD} text-right`}>{p.engagement7.toLocaleString()}</td>
                      <td className={`${TD} text-right`}>{p.views28.toLocaleString()}</td>
                      <td className={`${TD} text-right`}>
                        {p.followers === null ? "–" : p.followers.toLocaleString()}
                        {p.followersDelta7 !== null && <span className="ml-1 text-foreground-muted">({p.followersDelta7 > 0 ? "+" : ""}{p.followersDelta7})</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-3 overflow-x-auto rounded-2xl border border-border bg-surface">
              <table className="w-full min-w-[760px]">
                <thead>
                  <tr>
                    <th className={TH}>記事</th>
                    <th className={TH}>SNS</th>
                    <th className={`${TH} text-right`}>閲覧</th>
                    <th className={`${TH} text-right`}>リーチ</th>
                    <th className={`${TH} text-right`}>いいね</th>
                    <th className={`${TH} text-right`}>返信・コメント</th>
                    <th className={`${TH} text-right`}>リポスト</th>
                    <th className={`${TH} text-right`}>保存</th>
                    <th className={`${TH} text-right`}>反応計</th>
                  </tr>
                </thead>
                <tbody>
                  {social.topPosts.map((r) => (
                    <tr key={`${r.platform}-${r.externalId}`} className="border-t border-border">
                      <td className={`${TD} max-w-[300px]`}>
                        {r.slug ? (
                          <Link href={contentPath(r.slug)} target="_blank" className="text-accent-dark hover:underline">
                            {r.title}
                          </Link>
                        ) : (
                          r.title
                        )}
                      </td>
                      <td className={TD}>{PLATFORM_LABEL[r.platform]}</td>
                      <td className={`${TD} text-right`}>{r.views.toLocaleString()}</td>
                      <td className={`${TD} text-right`}>{r.reach.toLocaleString()}</td>
                      <td className={`${TD} text-right`}>{r.likes.toLocaleString()}</td>
                      <td className={`${TD} text-right`}>{r.replies.toLocaleString()}</td>
                      <td className={`${TD} text-right`}>{r.reposts.toLocaleString()}</td>
                      <td className={`${TD} text-right`}>{r.saves.toLocaleString()}</td>
                      <td className={`${TD} text-right`}>{engagementOf(r).toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {social.reels && <ReelSection reels={social.reels} />}
          </>
        )}
      </section>

      {/* タイトル・メタの最適化 */}
      <section id="optimize" className={`mt-6 ${CARD_CLASS}`}>
        <h2 className="font-display text-sm font-bold">タイトル・メタディスクリプションの最適化</h2>
        <p className="mt-1 text-[11px] text-foreground-muted">
          検索結果に出ているのに、順位のわりにクリックされていない記事を選び、AIが案を作ります。取り込みのたびに、直近7日の上限の範囲で作ります。
          変更したものは、変更前の28日と、変更後の28日を比べて評価し、はっきり悪化していれば、変更前の値へ自動で戻します。本文・記事タイトル・URLは変えません。
          {optimize.settings.mode === "shadow" && ` シャドーモードは${optimize.shadowDay}日目です(最初の2週間は、案を確認するだけにするのがおすすめです)。`}
          {` 直近7日に作った案: ${optimize.usedThisWeek} / ${optimize.settings.weeklyCap}件`}
        </p>
        <div className="mt-3">
          <OptimizePanel mode={optimize.settings.mode} weeklyCap={optimize.settings.weeklyCap} paused={optimize.settings.paused} proposals={optimize.proposals.map(toProposalItem)} />
        </div>
      </section>

      {/* 成長のための改善プラン */}
      <section id="growth" className={`mt-6 ${CARD_CLASS}`}>
        <h2 className="font-display text-sm font-bold">成長のための改善プラン(表示回数を増やす)</h2>
        <p className="mt-1 text-[11px] text-foreground-muted">
          検索で10〜40位あたりに出ている記事と、ほかの記事からのリンクが無い記事を選び、AIが「本文に追記する節」と「内部リンク」の編集案を作ります。
          <strong className="text-foreground">承認するまで、記事は変わりません。</strong>内容を確認して、チェックを入れたものだけ「選んだ編集を反映する」を押すと、記事の本文へ反映されます(反映後も「元に戻す」で戻せます)。
          {` 直近7日に作ったプラン: ${growth.usedThisWeek} / ${growth.weeklyCount}件・対応待ち: ${growth.open}件`}
        </p>
        <p className="mt-1 text-[11px] text-foreground-muted" data-testid="growth-effect-summary">
          {"効果測定(反映の前後で、同じ日数の表示回数を、サイト全体の増減で補正して比べます。反映後14日で途中経過、28日で確定): "}
          {growth.effects.measured + growth.effects.waiting === 0
            ? "まだ反映したプランがありません。"
            : `比べられたプラン ${growth.effects.measured}件(効果あり ${growth.effects.improved}・変化なし ${growth.effects.flat}・悪化 ${growth.effects.worse}・判断できない ${growth.effects.unclear})、測定待ち ${growth.effects.waiting}件`}
        </p>
        <div className="mt-3">
          <GrowthPanel weeklyCount={growth.weeklyCount} items={growth.rows.map(toGrowthItem)} />
        </div>
      </section>

      {/* 実行履歴 */}
      <section className="mt-6">
        <h2 className="font-display text-sm font-bold">取り込みの履歴</h2>
        <div className="mt-3 overflow-x-auto rounded-2xl border border-border bg-surface">
          <table className="w-full min-w-[480px]">
            <thead>
              <tr>
                <th className={TH}>開始</th>
                <th className={TH}>種類</th>
                <th className={TH}>期間</th>
                <th className={TH}>状態</th>
                <th className={TH}>内容</th>
              </tr>
            </thead>
            <tbody>
              {runs.length === 0 && (
                <tr>
                  <td className={`${TD} text-foreground-muted`} colSpan={5}>
                    まだ実行されていません。
                  </td>
                </tr>
              )}
              {runs.map((run) => {
                const params = run.params as { start?: string; end?: string };
                const result = run.result as unknown as CollectResult | null;
                return (
                  <tr key={run.id} className="border-t border-border">
                    <td className={TD}>{formatDateTime(run.startedAt)}</td>
                    <td className={TD}>{run.trigger === "manual" ? "手動" : "自動"}</td>
                    <td className={TD}>
                      {params.start} 〜 {params.end}
                    </td>
                    <td className={TD}>{RUN_STATUS_LABEL[run.status] ?? run.status}</td>
                    <td className={`${TD} text-foreground-muted`}>
                      {run.errorMessage ??
                        (result
                          ? `Search Console: ${STATUS_LABEL[result.gsc.status]}(${result.gsc.counts.pages ?? 0}ページ日・${result.gsc.counts.queries ?? 0}クエリ日) / GA4: ${STATUS_LABEL[result.ga4.status]}(${result.ga4.counts.pages ?? 0}ページ日)${result.instagram ? ` / Instagram: ${STATUS_LABEL[result.instagram.status]}(${result.instagram.counts.posts ?? 0}投稿)` : ""}${result.optimize ? ` / 最適化: ${result.optimize.status === "ok" ? `案${result.optimize.created.length}件・評価${result.optimize.evaluated.length}件` : result.optimize.reason ?? result.optimize.errors[0] ?? "エラー"}` : ""}`
                          : "")}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
