import Link from "next/link";
import { ChatPanel } from "./ChatPanel";

// 運用アシスタント(チャット): 運用の数字について質問し、必要な操作(案づくり・動作の切り替え・案の適用など)を、確認のうえで実行する。

export default function AdminOpsChatPage() {
  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="font-display text-xl font-black">運用アシスタント</h1>
        <Link href="/admin/ops/" className="text-xs font-semibold text-accent-dark hover:underline">
          ← 運用に戻る
        </Link>
      </div>
      <p className="mt-1 text-xs text-foreground-muted">
        取り込み済みの数字(検索・閲覧・SNS・案の状況)だけを根拠に答えます。操作が必要なときは、ボタンつきの提案が出ます(押すまで、何も実行されません)。
        記事の本文は変更できません。会話はこの画面を閉じると消えます。
      </p>
      <div className="mt-4">
        <ChatPanel />
      </div>
    </div>
  );
}
