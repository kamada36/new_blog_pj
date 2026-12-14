"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { startCollectAction } from "./actions";

const BUTTON =
  "rounded-full border border-border px-4 py-1.5 text-xs font-semibold hover:border-accent hover:text-accent-dark disabled:opacity-50";

/** 「今すぐ取り込む」ボタン。実行中は数秒おきに画面を更新して、終わったら結果を表示する。 */
export function RunPanel({ running }: { running: boolean }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => router.refresh(), 5000);
    return () => clearInterval(timer);
  }, [running, router]);

  async function start(days: number) {
    setPending(true);
    setError(null);
    try {
      const result = await startCollectAction({ days });
      if (!result.ok) setError(result.error);
      router.refresh();
    } catch {
      setError("取り込みを開始できませんでした。もう一度お試しください。");
    } finally {
      setPending(false);
    }
  }

  const disabled = pending || running;
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={BUTTON} disabled={disabled} onClick={() => start(7)}>
          直近7日を取り込む
        </button>
        <button type="button" className={BUTTON} disabled={disabled} onClick={() => start(28)}>
          直近28日を取り込む
        </button>
        <button type="button" className={BUTTON} disabled={disabled} onClick={() => start(90)}>
          過去90日を取り込む(初回)
        </button>
        {running && <span className="text-xs font-semibold text-accent-dark">取り込み中です…(自動で更新されます)</span>}
      </div>
      {error && (
        <p role="alert" className="mt-2 text-xs font-semibold text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}
