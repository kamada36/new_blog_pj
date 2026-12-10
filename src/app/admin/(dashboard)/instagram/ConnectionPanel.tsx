"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { WEEKDAY_LABELS } from "@/lib/instagram/format";
import { connectInstagramAction, disconnectInstagramAction, saveInstagramScheduleAction } from "./actions";

const BUTTON =
  "rounded-full border border-border px-4 py-1.5 text-xs font-semibold hover:border-accent hover:text-accent-dark disabled:opacity-50";
const PRIMARY_BUTTON =
  "rounded-full bg-accent px-4 py-1.5 text-xs font-semibold text-accent-contrast hover:bg-accent-dark disabled:opacity-50";
const INPUT = "rounded-lg border border-border bg-surface px-3 py-1.5 text-base outline-none sm:text-sm focus:border-accent";

/** Instagram連携(アクセストークンの登録)と、自動投稿する曜日・時間帯の設定。 */
export function ConnectionPanel({
  connected,
  username,
  tokenExpiresLabel,
  weekdays,
  frameStart,
  frameEnd,
}: {
  connected: boolean;
  username: string | null;
  tokenExpiresLabel: string | null;
  weekdays: number[];
  frameStart: string;
  frameEnd: string;
}) {
  const router = useRouter();
  const [token, setToken] = useState("");
  const [days, setDays] = useState<number[]>(weekdays);
  const [start, setStart] = useState(frameStart);
  const [end, setEnd] = useState(frameEnd);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  async function run(task: () => Promise<string | null>) {
    setBusy(true);
    setMessage(null);
    try {
      const error = await task();
      if (error) setMessage({ kind: "error", text: error });
      router.refresh();
    } catch (e) {
      setMessage({ kind: "error", text: e instanceof Error ? e.message : "処理に失敗しました。" });
    } finally {
      setBusy(false);
    }
  }

  const connect = () =>
    run(async () => {
      const result = await connectInstagramAction(token);
      if (!result.ok) return result.error;
      setToken("");
      setMessage({ kind: "ok", text: `@${result.username} と連携しました(アカウント種別: ${result.accountType || "不明"})。` });
      return null;
    });

  const saveSchedule = () =>
    run(async () => {
      const result = await saveInstagramScheduleAction({ weekdays: days, start, end });
      if (!result.ok) return result.error;
      setMessage({ kind: "ok", text: "投稿する曜日・時間帯を保存しました(すでに決まった予定は変わりません)。" });
      return null;
    });

  const disconnect = () =>
    run(async () => {
      if (!window.confirm("Instagramとの連携を解除しますか?(承認済みの投稿は、再び連携するまで投稿されません)")) return null;
      const result = await disconnectInstagramAction();
      return result.ok ? null : result.error;
    });

  return (
    <section className="rounded-2xl border border-border bg-surface p-4">
      <h2 className="text-sm font-bold">1. Instagram連携と投稿の設定</h2>

      {connected ? (
        <p className="mt-2 text-xs text-foreground-muted">
          連携中: <strong className="text-foreground">@{username}</strong>
          {tokenExpiresLabel && <>(アクセストークンの期限の目安: {tokenExpiresLabel}。期限が近づくと自動で更新します)</>}
        </p>
      ) : (
        <p className="mt-2 rounded-lg bg-accent-soft px-3 py-2 text-xs text-accent-dark">
          まだ連携していません。台本の作成と画像の確認はできますが、承認・自動投稿にはアクセストークンの登録が必要です。手順は
          docs/instagram-setup.md を参照してください。
        </p>
      )}

      <div className="mt-3 flex flex-wrap items-end gap-2">
        <label className="min-w-[16rem] flex-1 text-xs">
          <span className="font-semibold">{connected ? "アクセストークンを登録し直す" : "アクセストークン(Metaのダッシュボードで発行したもの)"}</span>
          <input
            type="password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            autoComplete="off"
            placeholder="IGAA…"
            className={`${INPUT} mt-1 block w-full`}
          />
        </label>
        <button type="button" onClick={connect} disabled={busy || token.trim() === ""} className={PRIMARY_BUTTON}>
          確認して連携
        </button>
        {connected && (
          <button type="button" onClick={disconnect} disabled={busy} className={BUTTON}>
            連携を解除
          </button>
        )}
      </div>

      <div className="mt-4 border-t border-border pt-3">
        <p className="text-xs font-semibold">自動投稿する曜日と時間帯(日本時間)</p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {WEEKDAY_LABELS.map((label, day) => (
            <label key={day} className="flex items-center gap-1 text-xs">
              <input
                type="checkbox"
                checked={days.includes(day)}
                onChange={(e) => setDays((prev) => (e.target.checked ? [...prev, day] : prev.filter((d) => d !== day)))}
              />
              {label}
            </label>
          ))}
          <span className="mx-2 hidden text-xs text-foreground-muted sm:inline">|</span>
          <input type="time" value={start} onChange={(e) => setStart(e.target.value)} className={INPUT} />
          <span className="text-xs">〜</span>
          <input type="time" value={end} onChange={(e) => setEnd(e.target.value)} className={INPUT} />
          <button type="button" onClick={saveSchedule} disabled={busy || days.length === 0} className={BUTTON}>
            保存
          </button>
        </div>
        <p className="mt-2 text-xs text-foreground-muted">
          承認すると、ここで選んだ曜日のうち、まだ投稿の無い日が近い順に割り当てられます。時刻は、時間帯の範囲でランダムに決まります(1日1投稿)。週3〜5本なら、3〜5つの曜日を選んでください。
        </p>
      </div>

      {message && (
        <p className={`mt-3 rounded-lg px-3 py-2 text-xs ${message.kind === "ok" ? "bg-accent-soft text-accent-dark" : "bg-red-50 text-red-600"}`}>{message.text}</p>
      )}
    </section>
  );
}
