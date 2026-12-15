"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { saveWeeklyAutoAction } from "./actions";

const INPUT = "w-20 rounded-lg border border-border bg-surface px-2 py-1.5 text-sm outline-none focus:border-accent";
const PRIMARY_BUTTON =
  "rounded-full bg-accent px-4 py-1.5 text-xs font-semibold text-accent-contrast hover:bg-accent-dark disabled:opacity-50";

/** 毎週日曜の朝に、数週間先の投稿案を自動で作って、承認待ちにする設定。承認は人が行う。 */
export function WeeklyPanel({
  enabled: initialEnabled,
  postsPerDay: initialPostsPerDay,
  weeksAhead: initialWeeksAhead,
  nextRun,
  nextStart,
  nextEnd,
}: {
  enabled: boolean;
  postsPerDay: number;
  weeksAhead: number;
  /** 次に自動作成が動く日曜(日本時間) */
  nextRun: string;
  /** その回で作る週の月曜・日曜 */
  nextStart: string;
  nextEnd: string;
}) {
  const router = useRouter();
  const [enabled, setEnabled] = useState(initialEnabled);
  const [postsPerDay, setPostsPerDay] = useState(initialPostsPerDay);
  const [weeksAhead, setWeeksAhead] = useState(initialWeeksAhead);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "notice" | "error"; text: string } | null>(null);

  async function save() {
    setBusy(true);
    setMessage(null);
    try {
      const result = await saveWeeklyAutoAction({ enabled, postsPerDay, weeksAhead });
      if (!result.ok) return setMessage({ kind: "error", text: result.error });
      setMessage({ kind: "notice", text: "保存しました。" });
      router.refresh();
    } catch (e) {
      setMessage({ kind: "error", text: e instanceof Error ? e.message : "保存に失敗しました。" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-2xl border border-border bg-surface p-4">
      <h2 className="text-sm font-bold">毎週の自動作成</h2>
      <p className="mt-1 text-xs text-foreground-muted">
        オンにすると、毎週日曜の朝(毎日の取り込みのあと)に、{weeksAhead}週先の月〜日の投稿案を自動で作ります。文面のまだ無い記事の投稿文を作り、空いている枠に順番制で割り当て、使い切った文面は言い回しを変えます。
        <strong className="text-foreground">作った案は「承認待ち」のままです。承認しないと投稿されません</strong>
        (承認されないまま投稿日が来た案は、自動で外れます)。作ったときと、金曜の朝に、Discordの承認待ちのチャンネルへお知らせします。承認した案は、毎朝のGASの取り込みで、スプレッドシートへ渡ります。
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-4 text-xs">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          自動で作る
        </label>
        <label className="flex flex-col gap-1">
          1日の投稿数
          <input type="number" min={1} max={10} value={postsPerDay} onChange={(e) => setPostsPerDay(Number(e.target.value) || 1)} className={INPUT} />
        </label>
        <label className="flex flex-col gap-1">
          何週先を作るか
          <input type="number" min={1} max={4} value={weeksAhead} onChange={(e) => setWeeksAhead(Number(e.target.value) || 1)} className={INPUT} />
        </label>
        <button type="button" onClick={save} disabled={busy} className={PRIMARY_BUTTON}>
          {busy ? "保存中…" : "保存"}
        </button>
      </div>
      {enabled && (
        <p className="mt-3 text-xs text-foreground-muted">
          次の自動作成: {nextRun}(日)の朝 → {nextStart}〜{nextEnd} の分(1日{postsPerDay}件)。承認の期間は、作成の翌日から、その週の始まりの前日までです。
        </p>
      )}
      {message && (
        <p className={`mt-3 rounded-lg px-3 py-2 text-xs ${message.kind === "error" ? "bg-red-50 text-red-600" : "bg-accent-soft text-accent-dark"}`}>{message.text}</p>
      )}
    </section>
  );
}
