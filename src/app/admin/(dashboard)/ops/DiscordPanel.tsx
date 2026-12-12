"use client";

import { useState } from "react";
import { registerDiscordCommandsAction, sendDiscordTestAction, sendWeeklyReportNowAction } from "./actions";

const BUTTON =
  "rounded-full border border-border px-4 py-1.5 text-xs font-semibold hover:border-accent hover:text-accent-dark disabled:opacity-50";

type Result = { ok: true; message: string } | { ok: false; error: string };

/** Discord連携の確認用ボタン(テスト送信・週次レポートの手動送信・コマンドの登録)。 */
export function DiscordPanel({ posting, commands }: { posting: boolean; commands: boolean }) {
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<Result | null>(null);

  async function run(action: () => Promise<Result>) {
    setPending(true);
    setResult(null);
    try {
      setResult(await action());
    } catch {
      setResult({ ok: false, error: "実行できませんでした。もう一度お試しください。" });
    } finally {
      setPending(false);
    }
  }

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={BUTTON} disabled={pending || !posting} onClick={() => run(sendDiscordTestAction)}>
          テストメッセージを送る
        </button>
        <button type="button" className={BUTTON} disabled={pending || !posting} onClick={() => run(sendWeeklyReportNowAction)}>
          週次レポートを今すぐ送る
        </button>
        <button type="button" className={BUTTON} disabled={pending || !commands} onClick={() => run(registerDiscordCommandsAction)}>
          スラッシュコマンドを登録する
        </button>
      </div>
      {result && (
        <p role="status" className={`mt-2 text-xs font-semibold ${result.ok ? "text-green-700" : "text-red-600"}`}>
          {result.ok ? result.message : result.error}
        </p>
      )}
    </div>
  );
}
