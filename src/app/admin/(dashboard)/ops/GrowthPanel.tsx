"use client";

import { useState } from "react";
import { applyGrowthAction, dismissGrowthAction, revertGrowthAction, saveGrowthCountAction } from "./actions";

const BUTTON = "rounded-full border border-border px-3 py-1 text-[11px] font-semibold hover:border-accent hover:text-accent-dark disabled:opacity-50";
const PRIMARY = "rounded-full bg-accent px-4 py-1.5 text-xs font-semibold text-accent-contrast hover:bg-accent-dark disabled:opacity-50";

export interface GrowthOpItem {
  id: string;
  type: "section" | "link" | "related";
  state: "pending" | "applied" | "skipped" | "reverted";
  /** 編集する記事 */
  articleTitle: string;
  articlePath: string;
  articleEditPath: string;
  /** section: 追記する本文 */
  markdown?: string;
  /** link */
  anchor?: string;
  context?: string;
  /** link / related */
  targetTitle?: string;
  reason?: string;
  note?: string;
}

export interface GrowthEffectItem {
  state: "waiting" | "interim" | "final" | "unavailable";
  verdict: "improved" | "worse" | "flat" | "unclear" | null;
  appliedDate: string;
  /** 反映前・反映後の実績(測定待ちのときは null) */
  before: string | null;
  after: string | null;
  /** 比べた期間の説明 */
  period: string | null;
  note: string;
  confounded: string | null;
}

export interface GrowthItem {
  id: string;
  title: string;
  /** 公開ページのパス */
  path: string;
  /** 管理画面の編集ページ */
  editPath: string;
  kind: "position" | "orphan";
  status: string;
  createdAt: string;
  summary: string;
  baseline: string;
  current: string | null;
  queries: string[];
  ops: GrowthOpItem[];
  effect: GrowthEffectItem | null;
}

const KIND: Record<string, { label: string; className: string }> = {
  position: { label: "順位を上げる余地あり", className: "bg-blue-100 text-blue-800" },
  orphan: { label: "内部リンクが無い", className: "bg-amber-100 text-amber-800" },
};
const STATUS: Record<string, string> = { open: "反映待ち", done: "反映済み", dismissed: "見送り" };
const OP_STATE: Record<string, { label: string; className: string }> = {
  pending: { label: "未反映", className: "bg-gray-100 text-gray-700" },
  applied: { label: "反映済み", className: "bg-green-100 text-green-800" },
  skipped: { label: "反映できなかった", className: "bg-red-100 text-red-700" },
  reverted: { label: "元に戻した", className: "bg-gray-100 text-gray-500" },
};
const VERDICT: Record<string, { label: string; className: string }> = {
  improved: { label: "効果あり", className: "bg-green-100 text-green-800" },
  worse: { label: "悪化", className: "bg-red-100 text-red-700" },
  flat: { label: "変化なし", className: "bg-gray-100 text-gray-700" },
  unclear: { label: "判断できない", className: "bg-gray-100 text-gray-700" },
};
const TYPE_LABEL = { section: "本文に節を追記", link: "本文中の語句を内部リンクに", related: "関連記事の一覧にリンクを追加" } as const;

type EditResult = { ok: true; applied: number; skipped: string[] } | { ok: false; error: string };

export function GrowthPanel({ weeklyCount, items }: { weeklyCount: number; items: GrowthItem[] }) {
  const [count, setCount] = useState(weeklyCount);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  // 反映するチェック(外したものだけ記録する)
  const [unchecked, setUnchecked] = useState<Set<string>>(new Set());

  const key = (planId: string, opId: string) => `${planId}:${opId}`;

  async function run(action: () => Promise<{ ok: true } | { ok: false; error: string } | EditResult>, success: (r: EditResult | { ok: true }) => string) {
    setPending(true);
    setMessage(null);
    try {
      const result = await action();
      setMessage(result.ok ? { ok: true, text: success(result) } : { ok: false, text: result.error });
    } catch {
      setMessage({ ok: false, text: "実行できませんでした。もう一度お試しください。" });
    } finally {
      setPending(false);
    }
  }

  const editMessage = (verb: string) => (r: EditResult | { ok: true }) => {
    if (!("applied" in r)) return "完了しました。";
    return r.skipped.length > 0 ? `${r.applied}件を${verb}ました。${r.skipped.length}件は${verb}れませんでした: ${r.skipped.slice(0, 2).join(" / ")}` : `${r.applied}件を${verb}ました。`;
  };

  return (
    <div>
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <label className="flex items-center gap-2">
          1週間(直近7日)に作る数
          <select value={count} onChange={(e) => setCount(Number(e.target.value))} disabled={pending} className="rounded border border-border bg-surface px-2 py-1">
            {Array.from({ length: 11 }, (_, i) => i).map((n) => (
              <option key={n} value={n}>
                {n === 0 ? "作らない" : `${n}件`}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className={PRIMARY} disabled={pending || count === weeklyCount} onClick={() => run(() => saveGrowthCountAction({ count }), () => "保存しました。")}>
          保存
        </button>
        {message && (
          <span role="status" className={`font-semibold ${message.ok ? "text-green-700" : "text-red-600"}`}>
            {message.text}
          </span>
        )}
      </div>

      <div className="mt-4 flex flex-col gap-3">
        {items.length === 0 ? (
          <p className="rounded-2xl border border-border bg-surface p-4 text-xs text-foreground-muted">
            まだ改善プランがありません。取り込みのあと、順位が10〜40位あたりの記事や、ほかの記事からのリンクが無い記事から、プランが作られます。
          </p>
        ) : (
          items.map((p) => {
            const kind = KIND[p.kind];
            const pendingOps = p.ops.filter((o) => o.state === "pending");
            const selected = pendingOps.filter((o) => !unchecked.has(key(p.id, o.id)));
            const appliedOps = p.ops.filter((o) => o.state === "applied");
            return (
              <article key={p.id} className="rounded-2xl border border-border bg-surface p-4 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <a href={p.path} target="_blank" rel="noreferrer" className="text-sm font-semibold hover:text-accent-dark">
                    {p.title}
                  </a>
                  <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${kind.className}`}>{kind.label}</span>
                  <span className="text-foreground-muted">{STATUS[p.status] ?? p.status}・{p.createdAt}</span>
                </div>
                <p className="mt-2 text-foreground-muted">
                  作成時(直近28日): {p.baseline}
                  {p.current && <> → 今(直近28日): {p.current}</>}
                  {p.queries.length > 0 && <> / 検索されている語: {p.queries.join("、")}</>}
                </p>
                <p className="mt-2">{p.summary}</p>

                <ul className="mt-3 flex flex-col gap-2">
                  {p.ops.map((o) => {
                    const state = OP_STATE[o.state];
                    return (
                      <li key={o.id} className="rounded-xl border border-border p-3">
                        <div className="flex flex-wrap items-center gap-2">
                          {o.state === "pending" && (
                            <input
                              type="checkbox"
                              aria-label="反映する"
                              checked={!unchecked.has(key(p.id, o.id))}
                              disabled={pending}
                              onChange={(e) =>
                                setUnchecked((prev) => {
                                  const next = new Set(prev);
                                  if (e.target.checked) next.delete(key(p.id, o.id));
                                  else next.add(key(p.id, o.id));
                                  return next;
                                })
                              }
                            />
                          )}
                          <span className="font-semibold">{TYPE_LABEL[o.type]}</span>
                          <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${state.className}`}>{state.label}</span>
                          <span className="text-foreground-muted">
                            対象: <a href={o.articleEditPath} className="hover:text-accent-dark">{o.articleTitle}</a>
                          </span>
                        </div>
                        {o.type === "section" && o.markdown && (
                          <details className="mt-2" open={o.state === "pending"}>
                            <summary className="cursor-pointer text-foreground-muted">追記する本文{o.reason ? `(${o.reason})` : ""}</summary>
                            <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap rounded-lg bg-background p-2 text-[11px] leading-relaxed">{o.markdown}</pre>
                          </details>
                        )}
                        {o.type === "link" && (
                          <p className="mt-2">
                            {o.context && <span className="text-foreground-muted">{o.context} </span>}→ 「{o.anchor}」を、<span className="font-semibold">{o.targetTitle}</span> へのリンクにします
                          </p>
                        )}
                        {o.type === "related" && (
                          <p className="mt-2">
                            「## 関連記事」に <span className="font-semibold">{o.targetTitle}</span> へのリンクを足します
                            {o.reason && <span className="text-foreground-muted">({o.reason})</span>}
                          </p>
                        )}
                        {o.note && <p className="mt-1 font-semibold text-red-600">{o.note}</p>}
                      </li>
                    );
                  })}
                </ul>

                {p.effect && (
                  <div className="mt-3 rounded-xl border border-border bg-background p-3" data-testid="growth-effect">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold">効果測定</span>
                      <span className="text-foreground-muted">反映日: {p.effect.appliedDate}</span>
                      {p.effect.state === "interim" && <span className="rounded-full bg-blue-100 px-2 py-0.5 text-[11px] font-semibold text-blue-800">途中経過</span>}
                      {p.effect.state === "final" && <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[11px] font-semibold text-gray-700">確定</span>}
                      {p.effect.verdict && (
                        <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${VERDICT[p.effect.verdict].className}`}>{VERDICT[p.effect.verdict].label}</span>
                      )}
                    </div>
                    {p.effect.before && p.effect.after && (
                      <p className="mt-2">
                        {p.effect.period && <span className="text-foreground-muted">{p.effect.period} </span>}
                        反映前: {p.effect.before} → 反映後: {p.effect.after}
                      </p>
                    )}
                    <p className="mt-1">{p.effect.note}</p>
                    {p.effect.confounded && <p className="mt-1 font-semibold text-amber-700">{p.effect.confounded}</p>}
                  </div>
                )}

                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {pendingOps.length > 0 && p.status === "open" && (
                    <button
                      type="button"
                      className={PRIMARY}
                      disabled={pending || selected.length === 0}
                      onClick={() => {
                        if (!window.confirm(`選んだ${selected.length}件の編集を、記事の本文へ反映します。公開中の記事がすぐに変わります(あとで「元に戻す」こともできます)。よろしいですか。`)) return;
                        void run(() => applyGrowthAction({ id: p.id, opIds: selected.map((o) => o.id) }), editMessage("反映し"));
                      }}
                    >
                      選んだ編集を反映する({selected.length}件)
                    </button>
                  )}
                  {appliedOps.length > 0 && (
                    <button
                      type="button"
                      className={BUTTON}
                      disabled={pending}
                      onClick={() => {
                        if (!window.confirm(`反映した${appliedOps.length}件の編集を、元に戻します。よろしいですか。`)) return;
                        void run(() => revertGrowthAction({ id: p.id, opIds: appliedOps.map((o) => o.id) }), editMessage("元に戻し"));
                      }}
                    >
                      反映した編集を元に戻す
                    </button>
                  )}
                  {p.status === "open" && (
                    <button type="button" className={BUTTON} disabled={pending} onClick={() => run(() => dismissGrowthAction({ id: p.id }), () => "「見送り」にしました。")}>
                      見送る
                    </button>
                  )}
                  <a href={p.editPath} className={BUTTON}>この記事を編集画面で開く</a>
                </div>
              </article>
            );
          })
        )}
      </div>
    </div>
  );
}
