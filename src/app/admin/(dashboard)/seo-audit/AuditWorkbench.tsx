"use client";

import Link from "next/link";
import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AuditArticle, NamedCannibalGroup, NamedOpportunity } from "@/lib/seo/audit/load";
import { INDEX_LABEL, recommendAction, type OpportunityKind } from "@/lib/seo/audit/rules";
import { inspectArticlesAction, type InspectedArticle } from "./actions";

const CARD_CLASS = "rounded-2xl border border-border bg-surface p-5";
const TH = "px-3 py-2 text-left text-[11px] font-semibold text-foreground-muted";
const TD = "px-3 py-2 align-top text-xs";
const BUTTON = "rounded-full border border-border px-4 py-1.5 text-xs font-semibold hover:border-accent hover:text-accent-dark disabled:opacity-50";

const STORAGE_KEY = "seo-audit-index-v1";
const BATCH_SIZE = 8;
const STORAGE_EVENT = "seo-audit-index-changed";

// 確認結果は、このブラウザの localStorage に保存する(サーバー側のDBは増やさない)。変更を画面に伝えるため、useSyncExternalStore で読む
function subscribeStored(callback: () => void): () => void {
  window.addEventListener(STORAGE_EVENT, callback);
  window.addEventListener("storage", callback);
  return () => {
    window.removeEventListener(STORAGE_EVENT, callback);
    window.removeEventListener("storage", callback);
  };
}
function readStoredRaw(): string | null {
  return window.localStorage.getItem(STORAGE_KEY);
}
function readStoredServer(): string | null {
  return null;
}
function parseStored(raw: string | null): StoredIndex | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as StoredIndex;
  } catch {
    return null;
  }
}

interface StoredIndex {
  checkedAt: string;
  results: Record<string, InspectedArticle>;
}

const INDEX_BADGE: Record<string, string> = {
  indexed: "bg-green-100 text-green-700",
  discovered_not_indexed: "bg-amber-100 text-amber-700",
  crawled_not_indexed: "bg-amber-100 text-amber-700",
  unknown: "bg-red-100 text-red-700",
  blocked: "bg-red-100 text-red-700",
  other_canonical: "bg-amber-100 text-amber-700",
  fetch_problem: "bg-red-100 text-red-700",
  failed: "bg-gray-100 text-gray-600",
};

const OPPORTUNITY_LABEL: Record<OpportunityKind, string> = {
  title_gap: "見出しに無い話題",
  near_miss: "惜しい順位",
  far: "順位が低い",
};

const VERDICT_LABEL: Record<string, { label: string; className: string }> = {
  improved: { label: "改善", className: "text-green-700" },
  worse: { label: "悪化", className: "text-red-600" },
  flat: { label: "変化なし", className: "text-foreground-muted" },
  unclear: { label: "判断できません(表示が少ない)", className: "text-foreground-muted" },
};

function rewriteEffectText(effect: AuditArticle["rewrite"]["effect"]): { text: string; className: string; detail: string | null } {
  if (!effect) return { text: "–", className: "text-foreground-muted", detail: null };
  if (effect.state === "waiting") return { text: `測定待ち(${effect.appliedDate}にリライト)`, className: "text-foreground-muted", detail: effect.note };
  if (effect.state === "unavailable") return { text: "測定できません", className: "text-foreground-muted", detail: effect.note };
  const verdict = effect.verdict ? VERDICT_LABEL[effect.verdict] : null;
  const prefix = effect.state === "interim" ? "途中経過: " : "";
  const detail = effect.before && effect.after ? `表示 ${effect.before.impressions}→${effect.after.impressions}回(前後${effect.windowDays}日)` : null;
  return { text: `${prefix}${verdict?.label ?? "–"}`, className: verdict?.className ?? "text-foreground-muted", detail: [detail, effect.confounded].filter(Boolean).join(" / ") || null };
}

function formatPosition(position: number | null): string {
  return position === null ? "–" : position.toFixed(1);
}

export function AuditWorkbench({
  articles,
  cannibal,
  opportunities,
  inspectionAvailable,
}: {
  articles: AuditArticle[];
  cannibal: NamedCannibalGroup[];
  opportunities: NamedOpportunity[];
  inspectionAvailable: boolean;
}) {
  const storedRaw = useSyncExternalStore(subscribeStored, readStoredRaw, readStoredServer);
  const stored = useMemo(() => parseStored(storedRaw), [storedRaw]);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [onlyActionable, setOnlyActionable] = useState(true);
  const cancelRef = useRef(false);

  async function runInspection(targets: AuditArticle[]) {
    if (targets.length === 0) return;
    cancelRef.current = false;
    setError(null);
    setProgress({ done: 0, total: targets.length });
    const merged: Record<string, InspectedArticle> = { ...(stored?.results ?? {}) };
    try {
      for (let i = 0; i < targets.length; i += BATCH_SIZE) {
        if (cancelRef.current) break;
        const batch = targets.slice(i, i + BATCH_SIZE);
        const result = await inspectArticlesAction(batch.map((a) => a.slug));
        if (!result.ok) {
          setError(result.error);
          break;
        }
        for (const r of result.results) merged[r.slug] = r;
        const next: StoredIndex = { checkedAt: new Date().toISOString(), results: merged };
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
        window.dispatchEvent(new Event(STORAGE_EVENT));
        setProgress({ done: Math.min(i + BATCH_SIZE, targets.length), total: targets.length });
      }
    } catch {
      setError("インデックス確認の途中で失敗しました。もう一度お試しください(確認済みの分は保存されています)。");
    } finally {
      setProgress(null);
    }
  }

  const rows = useMemo(() => {
    return articles
      .map((a) => {
        const index = stored?.results[a.slug];
        const effectState = a.rewrite.effect?.state;
        const recommendation = recommendAction({
          impressions90: a.impressions90,
          clicks90: a.clicks90,
          position90: a.position90,
          cannibalCount: a.cannibalCount,
          index: index?.category === "failed" ? undefined : index?.category,
          recentlyRewritten: effectState === "waiting" || effectState === "interim",
        });
        return { article: a, index, recommendation };
      })
      .sort((x, y) => y.recommendation.priority - x.recommendation.priority || y.article.impressions90 - x.article.impressions90);
  }, [articles, stored]);

  const visibleRows = onlyActionable ? rows.filter((r) => r.recommendation.kind !== "keep") : rows;
  const noImpressions = articles.filter((a) => a.impressions90 === 0);
  const busy = progress !== null;

  return (
    <div className="space-y-8">
      {/* インデックス確認 */}
      <section className={CARD_CLASS}>
        <h2 className="text-sm font-bold">インデックス確認(Googleに登録されているか)</h2>
        <p className="mt-1 text-xs text-foreground-muted">
          Search ConsoleのURL検査API(無料・1日2,000回まで)で、記事ごとの登録状況を調べます。結果はこのブラウザに保存され、下の表の「次にやること」に反映されます。
          {stored && <> 最終確認: {new Date(stored.checkedAt).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })}</>}
        </p>
        {!inspectionAvailable && (
          <p className="mt-2 text-xs font-semibold text-red-600">Search Consoleの認証情報が未設定のため、インデックス確認は使えません(設定は docs/seo-rewrite.md を参照)。</p>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button type="button" className={BUTTON} disabled={busy || !inspectionAvailable || noImpressions.length === 0} onClick={() => runInspection(noImpressions)}>
            表示のない記事だけ確認({noImpressions.length}件)
          </button>
          <button type="button" className={BUTTON} disabled={busy || !inspectionAvailable} onClick={() => runInspection(articles)}>
            すべて確認({articles.length}件)
          </button>
          {busy && (
            <>
              <span className="text-xs font-semibold text-accent-dark">
                確認中… {progress.done}/{progress.total}
              </span>
              <button type="button" className={BUTTON} onClick={() => (cancelRef.current = true)}>
                中止
              </button>
            </>
          )}
        </div>
        {error && (
          <p role="alert" className="mt-2 text-xs font-semibold text-red-600">
            {error}
          </p>
        )}
      </section>

      {/* 記事ごと */}
      <section className={CARD_CLASS}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-bold">記事ごとの診断(優先度の高い順)</h2>
          <label className="flex items-center gap-1.5 text-xs">
            <input type="checkbox" checked={onlyActionable} onChange={(e) => setOnlyActionable(e.target.checked)} />
            対応が必要な記事だけ表示
          </label>
        </div>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[960px] border-collapse">
            <thead>
              <tr className="border-b border-border">
                <th className={TH}>記事</th>
                <th className={TH}>表示(28日/90日)</th>
                <th className={TH}>クリック</th>
                <th className={TH}>平均順位</th>
                <th className={TH}>インデックス</th>
                <th className={TH}>次にやること</th>
                <th className={TH}>リライトの効果</th>
              </tr>
            </thead>
            <tbody>
              {visibleRows.map(({ article: a, index, recommendation }) => {
                const effect = rewriteEffectText(a.rewrite.effect);
                return (
                  <tr key={a.id} className="border-b border-border/60">
                    <td className={`${TD} max-w-[260px]`}>
                      <Link href={a.editPath} className="font-semibold hover:text-accent-dark">
                        {a.title}
                      </Link>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-foreground-muted">
                        <a href={a.path} target="_blank" rel="noreferrer" className="hover:text-accent-dark">
                          記事を開く
                        </a>
                        {a.affiliate && <span className="rounded bg-amber-100 px-1.5 py-0.5 text-amber-700">アフィリエイト</span>}
                        {a.rewrite.unconfirmed && <span className="rounded bg-gray-100 px-1.5 py-0.5">リライト未確定</span>}
                      </div>
                    </td>
                    <td className={TD}>
                      {a.impressions28} / {a.impressions90}
                    </td>
                    <td className={TD}>{a.clicks90}</td>
                    <td className={TD}>{formatPosition(a.position90)}</td>
                    <td className={TD}>
                      {index ? (
                        <span title={index.error ?? index.coverageState ?? ""} className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${INDEX_BADGE[index.category] ?? ""}`}>
                          {INDEX_LABEL[index.category]}
                        </span>
                      ) : (
                        <span className="text-foreground-muted">未確認</span>
                      )}
                      {index?.coverageState && <div className="mt-0.5 text-[11px] text-foreground-muted">{index.coverageState}</div>}
                    </td>
                    <td className={`${TD} max-w-[320px]`}>
                      <div className="font-semibold">{recommendation.label}</div>
                      <div className="mt-0.5 text-[11px] leading-relaxed text-foreground-muted">{recommendation.reason}</div>
                      {recommendation.rewrite && (
                        <Link href="/admin/rewrite" className="mt-1 inline-block text-[11px] font-semibold text-accent-dark hover:underline">
                          AIリライトへ
                        </Link>
                      )}
                    </td>
                    <td className={`${TD} max-w-[220px]`}>
                      <div className={`font-semibold ${effect.className}`}>{effect.text}</div>
                      {effect.detail && <div className="mt-0.5 text-[11px] leading-relaxed text-foreground-muted">{effect.detail}</div>}
                    </td>
                  </tr>
                );
              })}
              {visibleRows.length === 0 && (
                <tr>
                  <td className={TD} colSpan={7}>
                    対応が必要な記事はありません。
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* 競合 */}
      <section className={CARD_CLASS}>
        <h2 className="text-sm font-bold">同じ検索で競合している記事</h2>
        <p className="mt-1 text-xs text-foreground-muted">1つのクエリで複数の記事が表示されていると、順位が分散します。役割を分けるか、どちらかに寄せて内部リンクでつなぎます。</p>
        {cannibal.length === 0 ? (
          <p className="mt-3 text-xs text-foreground-muted">競合している記事は見つかりませんでした。</p>
        ) : (
          <ul className="mt-3 space-y-3">
            {cannibal.map((g) => (
              <li key={g.query} className="rounded-xl border border-border/70 p-3 text-xs">
                <div className="font-semibold">
                  「{g.query}」 <span className="font-normal text-foreground-muted">表示合計 {g.totalImpressions}回・クリック {g.totalClicks}回</span>
                </div>
                <ul className="mt-1.5 space-y-0.5">
                  {g.pages.map((p) => (
                    <li key={p.path} className="text-[11px] text-foreground-muted">
                      {p.title}(表示 {p.impressions}回・{Math.round(p.share * 100)}%・平均{p.position.toFixed(1)}位)
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* クエリの機会 */}
      <section className={CARD_CLASS}>
        <h2 className="text-sm font-bold">表示されているが順位が低い検索クエリ</h2>
        <p className="mt-1 text-xs text-foreground-muted">
          「見出しに無い話題」は、記事のタイトル・タグにクエリの言葉が含まれていないものです。見出しの追加や、専用の記事を作る候補になります。
        </p>
        {opportunities.length === 0 ? (
          <p className="mt-3 text-xs text-foreground-muted">該当するクエリは見つかりませんでした(取り込み済みの実績が少ない間は、少なくて正常です)。</p>
        ) : (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[640px] border-collapse">
              <thead>
                <tr className="border-b border-border">
                  <th className={TH}>クエリ</th>
                  <th className={TH}>表示</th>
                  <th className={TH}>クリック</th>
                  <th className={TH}>順位</th>
                  <th className={TH}>種類</th>
                  <th className={TH}>表示されている記事</th>
                </tr>
              </thead>
              <tbody>
                {opportunities.map((o) => (
                  <tr key={o.query} className="border-b border-border/60">
                    <td className={`${TD} font-semibold`}>{o.query}</td>
                    <td className={TD}>{o.impressions}</td>
                    <td className={TD}>{o.clicks}</td>
                    <td className={TD}>{o.position.toFixed(1)}</td>
                    <td className={TD}>
                      {OPPORTUNITY_LABEL[o.kind]}
                      {o.otherPages > 0 && <span className="ml-1 text-[11px] text-foreground-muted">(他に{o.otherPages}記事も表示)</span>}
                    </td>
                    <td className={`${TD} max-w-[260px]`}>{o.title}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
