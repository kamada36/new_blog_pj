import type { ArticleUsage } from "@/lib/sns/rotation";

const STATE_LABELS: Record<ArticleUsage["state"], string> = {
  ready: "",
  noText: "文面が未作成",
  needsApproval: "承認待ち",
  excluded: "対象外(すべてスキップ)",
};

/** 記事ごとの使用回数と、次に使う順の一覧。 */
export function RotationOverview({ usage }: { usage: ArticleUsage[] }) {
  const targets = usage.filter((u) => u.state !== "excluded");
  const unused = targets.filter((u) => u.used + u.upcoming === 0).length;

  return (
    <details className="rounded-2xl border border-border bg-surface p-4">
      <summary className="cursor-pointer text-sm font-bold">
        記事の使用状況(次に使う順)
        <span className="ml-2 text-xs font-normal text-foreground-muted">
          {unused > 0
            ? `${targets.length}記事のうち${targets.length - unused}記事を使用(予定を含む)・未使用${unused}記事`
            : `${targets.length}記事すべてを1回以上使用(予定を含む)`}
        </span>
      </summary>
      <p className="mt-2 text-xs text-foreground-muted">
        「使用」は投稿日が今日以前の承認済みの投稿、「予定」は明日以降の割り当てを数えます(実際に投稿できたかは、スプレッドシート側で確認してください)。
      </p>
      <div className="mt-3 max-h-96 overflow-auto">
        <table className="w-full min-w-[36rem] text-left text-xs">
          <thead className="sticky top-0 bg-surface text-foreground-muted">
            <tr>
              <th className="py-1 pr-2 font-semibold">順</th>
              <th className="py-1 pr-2 font-semibold">記事</th>
              <th className="py-1 pr-2 text-right font-semibold">使用</th>
              <th className="py-1 pr-2 text-right font-semibold">予定</th>
              <th className="py-1 pr-2 font-semibold">最後の使用</th>
              <th className="py-1 pr-2 font-semibold">次の予定</th>
              <th className="py-1 font-semibold">状態</th>
            </tr>
          </thead>
          <tbody>
            {usage.map((u, index) => (
              <tr key={u.articleId} className="border-t border-border">
                <td className="py-1 pr-2 text-foreground-muted">{u.state === "excluded" ? "-" : index + 1}</td>
                <td className="py-1 pr-2">{u.title}</td>
                <td className="py-1 pr-2 text-right">{u.used}回</td>
                <td className="py-1 pr-2 text-right">{u.upcoming}件</td>
                <td className="whitespace-nowrap py-1 pr-2">{u.lastUsedDate ?? "-"}</td>
                <td className="whitespace-nowrap py-1 pr-2">{u.nextDate ?? "-"}</td>
                <td className="py-1 text-red-600">{STATE_LABELS[u.state]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}
