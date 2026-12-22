"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { friendlyError } from "../stagedClient";
import { createReelWithVideo } from "./stagedClient";

export interface ReelCandidate {
  postId: string;
  title: string;
  variantLabel: string;
  /** その投稿の状態の表示名(承認待ち・投稿済みなど) */
  statusLabel: string;
}

const BUTTON = "rounded-full border border-border px-3 py-1 text-xs font-semibold hover:border-accent hover:text-accent-dark disabled:opacity-50";

/** リールにできる投稿(まだリールを作っていないカルーセル投稿)の一覧。「リールを作る」で、台本からリールの動画を作り始める。 */
export function CreateReelPanel({ candidates, total }: { candidates: ReelCandidate[]; total: number }) {
  const router = useRouter();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [progress, setProgress] = useState("");
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  async function create(postId: string) {
    setBusyId(postId);
    setMessage(null);
    try {
      const result = await createReelWithVideo(postId, setProgress);
      if (result.ok) setMessage({ kind: "ok", text: "リールを作成しました。動画の完成まで、1〜数分かかります(下の一覧で、状態が変わります)。" });
      else setMessage({ kind: "error", text: result.error });
      router.refresh();
    } catch (error) {
      setMessage({ kind: "error", text: friendlyError(error, "リールを作れませんでした。") });
    } finally {
      setBusyId(null);
      setProgress("");
    }
  }

  return (
    <section className="rounded-2xl border border-border bg-surface p-4">
      <h2 className="text-sm font-bold">リールを作る</h2>
      <p className="mt-1 text-xs text-foreground-muted">
        フィードに投稿し終えた投稿の表紙に、「更新したよ!」などの文字やステッカーが動く、約6秒の縦型の動画(リール)を作ります。見せ方は、手書きマーカー風・ステッカー風・スクラップブック風の3パターン×文言3種から、自動で選ばれます(音源をR2に置いていれば、BGMがランダムに入ります。無ければ無音です)。
        動画ができたら、内容を確認して承認すると、設定した曜日・時間帯に、サイトが自動でInstagramへ投稿します。
      </p>
      {candidates.length === 0 ? (
        <p className="mt-3 text-xs text-foreground-muted">リールにできる投稿は、ありません(フィードに投稿済みで、まだリールを作っていない投稿が、ここに出ます)。</p>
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
              <button type="button" disabled={busyId !== null} className={BUTTON} onClick={() => create(c.postId)}>
                {busyId === c.postId ? "作成中…" : "リールを作る"}
              </button>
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
