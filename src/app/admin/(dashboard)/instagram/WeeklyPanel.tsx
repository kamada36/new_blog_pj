"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { listInstagramImageJobsAction, saveInstagramWeeklyAction } from "./actions";
import { renderAllPages } from "./stagedClient";

const INPUT = "w-20 rounded-lg border border-border bg-surface px-2 py-1.5 text-sm outline-none focus:border-accent";
const PRIMARY_BUTTON =
  "rounded-full bg-accent px-4 py-1.5 text-xs font-semibold text-accent-contrast hover:bg-accent-dark disabled:opacity-50";
const BUTTON = "rounded-full border border-border px-4 py-1.5 text-xs font-semibold hover:border-accent hover:text-accent-dark disabled:opacity-50";

type Message = { kind: "notice" | "error"; text: string } | null;

/** 毎週日曜の朝に、数週間先の投稿案(台本と予定日)を自動で作って、承認待ちにする設定。画像づくりと承認は人が行う。 */
export function InstagramWeeklyPanel({
  enabled: initialEnabled,
  count: initialCount,
  weeksAhead: initialWeeksAhead,
  weekdayCount,
  nextRun,
  nextStart,
  nextEnd,
  needImages,
}: {
  enabled: boolean;
  count: number;
  weeksAhead: number;
  /** 設定している投稿曜日の数 */
  weekdayCount: number;
  nextRun: string;
  nextStart: string;
  nextEnd: string;
  /** 画像がまだ無い承認待ちの案の数 */
  needImages: number;
}) {
  const router = useRouter();
  const [enabled, setEnabled] = useState(initialEnabled);
  const [count, setCount] = useState(initialCount);
  const [weeksAhead, setWeeksAhead] = useState(initialWeeksAhead);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message>(null);

  async function save() {
    setBusy(true);
    setMessage(null);
    try {
      const result = await saveInstagramWeeklyAction({ enabled, count, weeksAhead });
      if (!result.ok) return setMessage({ kind: "error", text: result.error });
      setMessage({ kind: "notice", text: "保存しました。" });
      router.refresh();
    } catch (e) {
      setMessage({ kind: "error", text: e instanceof Error ? e.message : "保存に失敗しました。" });
    } finally {
      setBusy(false);
    }
  }

  /** 画像がまだ無い承認待ちの案すべてに、画像を描く(1件ずつ。数枚ずつ分けて呼ぶ)。 */
  async function renderAll() {
    setBusy(true);
    setMessage(null);
    try {
      const listed = await listInstagramImageJobsAction();
      if (!listed.ok) return setMessage({ kind: "error", text: listed.error });
      if (listed.jobs.length === 0) return setMessage({ kind: "notice", text: "画像を作る案はありません。" });
      const errors: string[] = [];
      for (let i = 0; i < listed.jobs.length; i++) {
        const job = listed.jobs[i];
        const result = await renderAllPages(job.id, job.pageCount, (text) => setMessage({ kind: "notice", text: `(${i + 1}/${listed.jobs.length}件目)${text}` }));
        if (!result.ok) errors.push(result.error);
      }
      setMessage(
        errors.length === 0
          ? { kind: "notice", text: `${listed.jobs.length}件の画像を作りました。承認待ちで内容を確認して、承認してください。` }
          : { kind: "error", text: [`${listed.jobs.length - errors.length}件は作れましたが、${errors.length}件に失敗しました。`, ...errors.slice(0, 3)].join("\n") }
      );
      router.refresh();
    } catch (e) {
      setMessage({ kind: "error", text: e instanceof Error ? e.message : "画像の作成に失敗しました。" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-2xl border border-border bg-surface p-4">
      <h2 className="text-sm font-bold">毎週の自動作成</h2>
      <p className="mt-1 text-xs text-foreground-muted">
        オンにすると、毎週日曜の朝(毎日の取り込みのあと)に、{weeksAhead}週先の月〜日の投稿案(台本・キャプション・予定日)を自動で作って、承認待ちにします。溜まっている日付なしの承認待ちの案があれば、先にそれへ予定日を予約します。
        <strong className="text-foreground">画像は自動では作りません。下の「画像をまとめて作る」で作り、内容を確認して承認してください。</strong>
        承認すると、予約した日時に自動で投稿されます。承認しないまま日時を過ぎた案は、投稿されません。作ったときと、金曜の朝に、Discordの承認待ちのチャンネルへお知らせします。
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-4 text-xs">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          自動で作る
        </label>
        <label className="flex flex-col gap-1">
          1週間の本数(1日1本まで)
          <input type="number" min={1} max={7} value={count} onChange={(e) => setCount(Number(e.target.value) || 1)} className={INPUT} />
        </label>
        <label className="flex flex-col gap-1">
          何週先を作るか
          <input type="number" min={1} max={4} value={weeksAhead} onChange={(e) => setWeeksAhead(Number(e.target.value) || 1)} className={INPUT} />
        </label>
        <button type="button" onClick={save} disabled={busy} className={PRIMARY_BUTTON}>
          {busy ? "処理中…" : "保存"}
        </button>
      </div>
      {count > weekdayCount && (
        <p className="mt-2 text-xs text-foreground-muted">
          本数が、上の設定の「投稿する曜日」({weekdayCount}日)より多いため、足りない分は、設定にない曜日にも入ります。
        </p>
      )}
      {enabled && (
        <p className="mt-3 text-xs text-foreground-muted">
          次の自動作成: {nextRun}(日)の朝 → {nextStart}〜{nextEnd} に、{count}本分。承認の期間は、作成の翌日から、その週の始まりの前日までです。
        </p>
      )}
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button type="button" onClick={renderAll} disabled={busy || needImages === 0} className={BUTTON}>
          画像をまとめて作る(未作成 {needImages}件)
        </button>
        <span className="text-xs text-foreground-muted">画像づくりには、1件あたり数十秒かかります。作成中は、このページを開いたままにしてください。</span>
      </div>
      {message && (
        <p className={`mt-3 whitespace-pre-line rounded-lg px-3 py-2 text-xs ${message.kind === "error" ? "bg-red-50 text-red-600" : "bg-accent-soft text-accent-dark"}`}>{message.text}</p>
      )}
    </section>
  );
}
