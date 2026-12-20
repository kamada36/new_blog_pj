"use client";

import { useState } from "react";
import { growthPlanAction, saveGrowthCountAction } from "./actions";

const BUTTON = "rounded-full border border-border px-3 py-1 text-[11px] font-semibold hover:border-accent hover:text-accent-dark disabled:opacity-50";
const PRIMARY = "rounded-full bg-accent px-4 py-1.5 text-xs font-semibold text-accent-contrast hover:bg-accent-dark disabled:opacity-50";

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
  additions: { heading: string; reason: string; query?: string }[];
  outgoing: { title: string; anchor: string; note?: string; path: string }[];
  incoming: { title: string; anchor: string; path: string; editPath: string }[];
  baseline: string;
  current: string | null;
  queries: string[];
}

const KIND: Record<string, { label: string; className: string }> = {
  position: { label: "順位を上げる余地あり", className: "bg-blue-100 text-blue-800" },
  orphan: { label: "内部リンクが無い", className: "bg-amber-100 text-amber-800" },
};
const STATUS: Record<string, string> = { open: "対応待ち", done: "対応した", dismissed: "見送り" };

type Result = { ok: true } | { ok: false; error: string };

export function GrowthPanel({ weeklyCount, items }: { weeklyCount: number; items: GrowthItem[] }) {
  const [count, setCount] = useState(weeklyCount);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  async function run(action: () => Promise<Result>, success: string) {
    setPending(true);
    setMessage(null);
    try {
      const result = await action();
      setMessage(result.ok ? { ok: true, text: success } : { ok: false, text: result.error });
    } catch {
      setMessage({ ok: false, text: "実行できませんでした。もう一度お試しください。" });
    } finally {
      setPending(false);
    }
  }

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
        <button type="button" className={PRIMARY} disabled={pending || count === weeklyCount} onClick={() => run(() => saveGrowthCountAction({ count }), "保存しました。")}>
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
                {p.additions.length > 0 && (
                  <div className="mt-2">
                    <p className="font-semibold">本文に追記したい内容</p>
                    <ul className="mt-1 list-disc pl-5">
                      {p.additions.map((a) => (
                        <li key={a.heading}>
                          <span className="font-semibold">{a.heading}</span>
                          <span className="text-foreground-muted">:{a.reason}{a.query ? `(狙う語: ${a.query})` : ""}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {p.outgoing.length > 0 && (
                  <div className="mt-2">
                    <p className="font-semibold">この記事から、ほかの記事へ張るリンク</p>
                    <ul className="mt-1 list-disc pl-5">
                      {p.outgoing.map((o) => (
                        <li key={o.path}>
                          「{o.anchor}」→ <a href={o.path} target="_blank" rel="noreferrer" className="hover:text-accent-dark">{o.title}</a>
                          {o.note && <span className="text-foreground-muted">({o.note})</span>}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {p.incoming.length > 0 && (
                  <div className="mt-2">
                    <p className="font-semibold">ほかの記事から、この記事へ張るリンク</p>
                    <ul className="mt-1 list-disc pl-5">
                      {p.incoming.map((o) => (
                        <li key={o.path}>
                          <a href={o.editPath} className="hover:text-accent-dark">{o.title}</a> の本文に、「{o.anchor}」でリンク
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <a href={p.editPath} className={BUTTON}>この記事を編集する</a>
                  {p.status === "open" && (
                    <>
                      <button type="button" className={BUTTON} disabled={pending} onClick={() => run(() => growthPlanAction({ id: p.id, status: "done" }), "「対応した」にしました。")}>
                        対応した
                      </button>
                      <button type="button" className={BUTTON} disabled={pending} onClick={() => run(() => growthPlanAction({ id: p.id, status: "dismissed" }), "「見送り」にしました。")}>
                        見送る
                      </button>
                    </>
                  )}
                </div>
              </article>
            );
          })
        )}
      </div>
    </div>
  );
}
