"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { friendlyError } from "../stagedClient";
import { REEL_KIND_LABELS, REEL_KIND_SUMMARIES, type ReelKind } from "@/lib/instagram/reel/kinds";
import { createReelWithVideo } from "./stagedClient";

export interface ReelCandidate {
  postId: string;
  title: string;
  variantLabel: string;
  /** その投稿の状態の表示名(承認待ち・投稿済みなど) */
  statusLabel: string;
  /** すでに作った種別(ストーリー・リール) */
  has: { story: boolean; reel: boolean };
}

const BUTTON = "rounded-full border border-border px-3 py-1 text-xs font-semibold hover:border-accent hover:text-accent-dark disabled:opacity-50";

/** ストーリー・リールにできる投稿(まだ作っていない種別があるカルーセル投稿)の一覧。ボタンで、台本から動画を作り始める。 */
export function CreateReelPanel({ candidates, total }: { candidates: ReelCandidate[]; total: number }) {
  const router = useRouter();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [progress, setProgress] = useState("");
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  async function create(postId: string, kind: ReelKind) {
    setBusyKey(`${postId}:${kind}`);
    setMessage(null);
    try {
      const result = await createReelWithVideo(postId, kind, setProgress);
      if (result.ok) setMessage({ kind: "ok", text: `${REEL_KIND_LABELS[kind]}を作成しました。動画の完成まで、1〜数分かかります(下の一覧で、状態が変わります)。` });
      else setMessage({ kind: "error", text: result.error });
      router.refresh();
    } catch (error) {
      setMessage({ kind: "error", text: friendlyError(error, "作成できませんでした。") });
    } finally {
      setBusyKey(null);
      setProgress("");
    }
  }

  return (
    <section className="rounded-2xl border border-border bg-surface p-4">
      <h2 className="text-sm font-bold">ストーリー・リールを作る</h2>
      <ul className="mt-1 space-y-1 text-xs text-foreground-muted">
        <li>
          <span className="font-semibold">{REEL_KIND_LABELS.story}</span>: {REEL_KIND_SUMMARIES.story}見せ方は、手書きマーカー風・ステッカー風・スクラップブック風の3パターン×文言3種から、自動で選ばれます。
        </li>
        <li>
          <span className="font-semibold">{REEL_KIND_LABELS.reel}</span>: {REEL_KIND_SUMMARIES.reel}キャプションは、フィード投稿のものから始まります(編集できます)。
        </li>
        <li>音源をR2に置いていれば、BGMがランダムに入ります(無ければ無音です)。動画ができたら、内容を確認して承認すると、設定した曜日・時間帯に、サイトが自動でInstagramへ投稿します。</li>
      </ul>
      {candidates.length === 0 ? (
        <p className="mt-3 text-xs text-foreground-muted">作れる投稿は、ありません(フィードに投稿済みで、ストーリー・リールのどちらかが、まだ無い投稿が、ここに出ます)。</p>
      ) : (
        <ul className="mt-3 divide-y divide-border">
          {candidates.map((c) => (
            <li key={c.postId} className="flex items-center justify-between gap-3 py-2">
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold">{c.title}</p>
                <p className="text-xs text-foreground-muted">
                  {c.variantLabel} · フィード: {c.statusLabel}
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap justify-end gap-2">
                {(["story", "reel"] as const).map((kind) => (
                  <button key={kind} type="button" disabled={busyKey !== null || c.has[kind]} className={BUTTON} onClick={() => create(c.postId, kind)} title={c.has[kind] ? "作成済みです(下の一覧にあります)" : undefined}>
                    {busyKey === `${c.postId}:${kind}` ? "作成中…" : c.has[kind] ? `${REEL_KIND_LABELS[kind]}: 作成済み` : `${REEL_KIND_LABELS[kind]}を作る`}
                  </button>
                ))}
              </div>
            </li>
          ))}
        </ul>
      )}
      {total > candidates.length && <p className="mt-2 text-xs text-foreground-muted">ほか{total - candidates.length}件(新しい投稿から、{candidates.length}件を表示しています)。</p>}
      {progress && <p className="mt-2 text-xs text-foreground-muted">{progress}</p>}
      {message && <p className={`mt-2 text-xs ${message.kind === "ok" ? "text-green-700" : "text-red-600"}`}>{message.text}</p>}
    </section>
  );
}
