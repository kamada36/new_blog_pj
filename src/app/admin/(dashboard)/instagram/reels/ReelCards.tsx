"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { CAPTION_MAX_CHARS, countChars, IG_STATUS_LABELS, isIgStatus, type IgStatus } from "@/lib/instagram/format";
import { REEL_KIND_LABELS, type ReelKind } from "@/lib/instagram/reel/kinds";
import { friendlyError } from "../stagedClient";
import {
  approveReelAction,
  deleteReelAction,
  publishReelNowAction,
  rescheduleReelAction,
  retryReelAction,
  revertReelToDraftAction,
  saveReelCaptionAction,
  skipReelAction,
  unapproveReelAction,
} from "./actions";
import { rebuildReelVideo } from "./stagedClient";

export interface ReelRow {
  id: string;
  /** story = ストーリー(告知動画) / reel = リール(投稿の内容をまとめた動画) */
  kind: ReelKind;
  title: string;
  variantLabel: string;
  status: string;
  /** "none" | "building" | "ready" | "error" */
  videoStatus: string;
  videoError: string | null;
  videoUrl: string | null;
  coverUrl: string | null;
  durationSec: number | null;
  /** 動画の見せ方(ストーリーはパターン、リールは項目の数)の名前 */
  lookLabel: string;
  /** 投稿のあと、自動で作った動画 */
  auto: boolean;
  /** 動画に入れたBGMの名前(無音なら null) */
  bgmName: string | null;
  /** 動画が、いまの台本・設定と合っていない(動画の作り直しが必要) */
  stale: boolean;
  caption: string;
  scheduledLabel: string | null;
  /** 日本時間の "yyyy-MM-ddTHH:mm"(日時の入力欄の値) */
  scheduledInput: string;
  postedLabel: string | null;
  permalink: string | null;
  errorMessage: string | null;
  attempts: number;
}

const BUTTON = "rounded-full border border-border px-3 py-1 text-xs font-semibold hover:border-accent hover:text-accent-dark disabled:opacity-50";
const PRIMARY_BUTTON = "rounded-full bg-accent px-3 py-1 text-xs font-semibold text-accent-contrast hover:bg-accent-dark disabled:opacity-50";
const DANGER_BUTTON = "rounded-full border border-red-200 px-3 py-1 text-xs font-semibold text-red-600 hover:bg-red-50 disabled:opacity-50";
const INPUT = "w-full rounded-lg border border-border bg-surface px-3 py-1.5 text-base outline-none sm:text-sm focus:border-accent";

const STATUS_CLASS: Record<IgStatus, string> = {
  draft: "bg-surface-muted text-foreground-muted",
  approved: "bg-accent-soft text-accent-dark",
  publishing: "bg-accent-soft text-accent-dark",
  posted: "bg-green-50 text-green-700",
  error: "bg-red-50 text-red-600",
  skipped: "bg-surface-muted text-foreground-muted",
};

type Result = { ok: true } | { ok: false; error: string };

/** 動画を作っている途中・投稿している途中のものがあれば、数秒おきに最新の状態を読み直す */
function useAutoRefresh(active: boolean) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => router.refresh(), 5000);
    return () => clearInterval(timer);
  }, [active, router]);
}

export function ReelCards({ reels, connected }: { reels: ReelRow[]; connected: boolean }) {
  useAutoRefresh(reels.some((r) => r.videoStatus === "building" || r.status === "publishing"));
  if (reels.length === 0) return <p className="mt-4 rounded-2xl border border-border bg-surface p-6 text-sm text-foreground-muted">該当するストーリー・リールはありません。</p>;
  return (
    <ul className="mt-4 flex flex-col gap-4">
      {reels.map((reel) => (
        <ReelCard key={reel.id} reel={reel} connected={connected} />
      ))}
    </ul>
  );
}

function ReelCard({ reel, connected }: { reel: ReelRow; connected: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [caption, setCaption] = useState(reel.caption);
  const [scheduledInput, setScheduledInput] = useState(reel.scheduledInput);

  const status: IgStatus = isIgStatus(reel.status) ? reel.status : "draft";
  const building = reel.videoStatus === "building";
  const videoReady = reel.videoStatus === "ready" && Boolean(reel.videoUrl) && !reel.stale;
  const label = REEL_KIND_LABELS[reel.kind];
  /** ストーリーには、キャプションを付けられない */
  const hasCaption = reel.kind === "reel";
  const captionOver = hasCaption && countChars(caption) > CAPTION_MAX_CHARS;

  async function run(task: () => Promise<Result>, success: string) {
    setBusy(true);
    setMessage(null);
    try {
      const result = await task();
      setMessage(result.ok ? { kind: "ok", text: success } : { kind: "error", text: result.error });
      if (result.ok) router.refresh();
    } catch (error) {
      setMessage({ kind: "error", text: friendlyError(error, "操作に失敗しました。") });
    } finally {
      setBusy(false);
    }
  }

  async function rebuild() {
    setBusy(true);
    setMessage(null);
    try {
      const result = await rebuildReelVideo(reel.id, setProgress);
      setMessage(result.ok ? { kind: "ok", text: "動画の作成を始めました。完成まで、1〜数分かかります。" } : { kind: "error", text: result.error });
      router.refresh();
    } catch (error) {
      setMessage({ kind: "error", text: friendlyError(error, "動画を作れませんでした。") });
    } finally {
      setBusy(false);
      setProgress("");
    }
  }

  async function approve() {
    setBusy(true);
    setMessage(null);
    try {
      const result = await approveReelAction([reel.id]);
      if (!result.ok) setMessage({ kind: "error", text: result.error });
      else if (result.approved === 0) setMessage({ kind: "error", text: result.rejected[0]?.reason ?? "承認できませんでした。" });
      else {
        setMessage({ kind: "ok", text: "承認しました。予定の日時に、自動で投稿されます。" });
        router.refresh();
      }
    } catch (error) {
      setMessage({ kind: "error", text: friendlyError(error, "承認に失敗しました。") });
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="rounded-2xl border border-border bg-surface p-4">
      <div className="flex flex-col gap-4 sm:flex-row">
        <div className="shrink-0">
          {videoReady && reel.videoUrl ? (
            <video src={reel.videoUrl} poster={reel.coverUrl ?? undefined} controls playsInline preload="metadata" className="aspect-[9/16] w-44 rounded-xl bg-black" />
          ) : (
            <div className="flex aspect-[9/16] w-44 items-center justify-center rounded-xl bg-surface-muted p-3 text-center text-xs text-foreground-muted">
              {building ? "動画を作っています…" : reel.stale && reel.videoStatus === "ready" ? "動画が古くなっています" : "動画は、まだありません"}
            </div>
          )}
          {reel.durationSec != null && videoReady && <p className="mt-1 text-center text-xs text-foreground-muted">{Math.round(reel.durationSec)}秒 · {reel.lookLabel}{reel.bgmName ? ` · ♪ ${reel.bgmName}` : " · 無音"}</p>}
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${STATUS_CLASS[status]}`}>{IG_STATUS_LABELS[status]}</span>
            <span className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${reel.kind === "story" ? "bg-pink-100 text-pink-700" : "bg-accent-soft text-accent-dark"}`}>{label}</span>
            {reel.auto && <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-bold text-amber-800">自動作成</span>}
            <span className="text-xs text-foreground-muted">{reel.variantLabel}</span>
            {building && <span className="text-xs font-semibold text-accent-dark">動画を作成中…</span>}
          </div>
          <h3 className="mt-1 text-sm font-bold">{reel.title}</h3>

          {reel.status === "approved" && reel.scheduledLabel && <p className="mt-1 text-xs text-foreground-muted">投稿予定: {reel.scheduledLabel}</p>}
          {reel.status === "posted" && (
            <p className="mt-1 text-xs text-foreground-muted">
              投稿日時: {reel.postedLabel}
              {reel.permalink && (
                <>
                  {" "}
                  <a href={reel.permalink} target="_blank" rel="noopener noreferrer" className="text-accent-dark underline">
                    Instagramで見る
                  </a>
                </>
              )}
            </p>
          )}
          {reel.status === "publishing" && <p className="mt-1 text-xs text-foreground-muted">Instagramへ投稿中です(動画の処理に、数分かかることがあります)。</p>}
          {reel.videoError && reel.videoStatus === "error" && <p className="mt-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600">動画の作成に失敗しました: {reel.videoError}</p>}
          {reel.errorMessage && (reel.status === "error" || reel.status === "approved") && (
            <p className="mt-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600">
              {reel.errorMessage}
              {reel.attempts > 0 && `(${reel.attempts}回目)`}
            </p>
          )}

          {!hasCaption ? (
            <p className="mt-3 text-xs text-foreground-muted">ストーリーには、キャプションを付けられません(投稿から24時間で消えます)。</p>
          ) : reel.status !== "posted" && reel.status !== "publishing" ? (
            <div className="mt-3">
              <label className="block text-xs">
                <span className="flex justify-between font-semibold">
                  キャプション
                  <span className={captionOver ? "font-bold text-red-600" : "font-normal text-foreground-muted"}>
                    {countChars(caption)}/{CAPTION_MAX_CHARS}字
                  </span>
                </span>
                <textarea value={caption} onChange={(e) => setCaption(e.target.value)} rows={4} className={`${INPUT} mt-1`} />
              </label>
              {caption !== reel.caption && (
                <button type="button" disabled={busy || captionOver} className={`${BUTTON} mt-2`} onClick={() => run(() => saveReelCaptionAction({ id: reel.id, caption }), "キャプションを保存しました。")}>
                  キャプションを保存
                </button>
              )}
            </div>
          ) : (
            <p className="mt-3 line-clamp-3 whitespace-pre-wrap text-xs text-foreground-muted">{reel.caption}</p>
          )}

          {reel.status === "approved" && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <input type="datetime-local" value={scheduledInput} onChange={(e) => setScheduledInput(e.target.value)} className={`${INPUT} !w-auto`} />
              <button type="button" disabled={busy || !scheduledInput || scheduledInput === reel.scheduledInput} className={BUTTON} onClick={() => run(() => rescheduleReelAction({ id: reel.id, scheduledAt: scheduledInput }), "投稿予定の日時を変えました。")}>
                日時を変更
              </button>
            </div>
          )}

          <div className="mt-3 flex flex-wrap items-center gap-2">
            {(reel.status === "draft" || reel.status === "skipped") && (
              <button type="button" disabled={busy || building || !videoReady || !connected || captionOver} className={PRIMARY_BUTTON} onClick={approve} title={!videoReady ? "動画ができてから、承認できます" : undefined}>
                承認する
              </button>
            )}
            {reel.status === "approved" && (
              <button type="button" disabled={busy} className={BUTTON} onClick={() => run(() => unapproveReelAction(reel.id), "承認を取り消しました。")}>
                承認を取り消す
              </button>
            )}
            {(reel.status === "draft" || reel.status === "skipped" || reel.status === "approved" || reel.status === "error") && (
              <button
                type="button"
                disabled={busy || building || !videoReady || !connected}
                className={BUTTON}
                onClick={() => {
                  if (window.confirm(`この${label}を、いますぐInstagramに投稿します。よろしいですか?`)) void run(() => publishReelNowAction(reel.id), "投稿を始めました。数分後に、状態が「投稿済み」になります。");
                }}
              >
                今すぐ投稿
              </button>
            )}
            {reel.status === "error" && (
              <button type="button" disabled={busy} className={BUTTON} onClick={() => run(() => retryReelAction(reel.id), "投稿待ちに戻しました。次の自動実行で、投稿されます。")}>
                再試行
              </button>
            )}
            {reel.status !== "posted" && reel.status !== "publishing" && (
              <button type="button" disabled={busy || building} className={BUTTON} onClick={rebuild}>
                {reel.videoStatus === "none" ? "動画を作る" : "動画を作り直す"}
              </button>
            )}
            {(reel.status === "draft" || reel.status === "approved" || reel.status === "error") && (
              <button type="button" disabled={busy} className={BUTTON} onClick={() => run(() => skipReelAction(reel.id), "スキップにしました。")}>
                スキップ
              </button>
            )}
            {reel.status === "posted" && (
              <button
                type="button"
                disabled={busy}
                className={BUTTON}
                onClick={() => {
                  if (window.confirm(`この${label}を下書きに戻します。\n投稿の記録(URL・投稿日時)は消えます。\n\nInstagramにまだ残っている場合は、先にInstagram側で削除してください(そのまま再投稿すると、二重投稿になります)。\nよろしいですか?`)) {
                    void run(() => revertReelToDraftAction(reel.id), "下書きに戻しました。");
                  }
                }}
              >
                下書きに戻す
              </button>
            )}
            {reel.status !== "posted" && reel.status !== "publishing" && (
              <button
                type="button"
                disabled={busy}
                className={DANGER_BUTTON}
                onClick={() => {
                  if (window.confirm(`この${label}(動画も)を削除します。元の投稿は残ります。よろしいですか?`)) void run(() => deleteReelAction(reel.id), "削除しました。");
                }}
              >
                削除
              </button>
            )}
          </div>

          {progress && <p className="mt-2 text-xs text-foreground-muted">{progress}</p>}
          {message && <p className={`mt-2 text-xs ${message.kind === "ok" ? "text-green-700" : "text-red-600"}`}>{message.text}</p>}
        </div>
      </div>
    </li>
  );
}
