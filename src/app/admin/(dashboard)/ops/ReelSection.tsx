import Link from "next/link";
import { contentPath } from "@/lib/slug";
import type { ReelSummary } from "@/lib/ops/social/report";

const TH = "px-3 py-2 text-left text-[11px] font-semibold text-foreground-muted";
const TD = "px-3 py-2 align-top text-xs";

function formatDateTime(date: Date): string {
  return new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(date);
}

/** Instagramのリール(告知リール)の反応。リールは、フィードと閲覧の意味が違うため、上のSNSごとの集計には混ぜず、ここに別に出す。 */
export function ReelSection({ reels }: { reels: ReelSummary }) {
  const feed = reels.feedAvgViews28;
  const stat = (label: string, value: string, note?: string) => (
    <div className="rounded-xl border border-border px-3 py-2">
      <p className="text-[11px] text-foreground-muted">{label}</p>
      <p className="text-base font-bold">{value}</p>
      {note && <p className="text-[11px] text-foreground-muted">{note}</p>}
    </div>
  );
  return (
    <div className="mt-6">
      <h3 className="font-display text-sm font-bold">Instagramのリール(投稿から30日以内・最新の累計)</h3>
      <p className="mt-1 text-[11px] text-foreground-muted">
        フィードの告知リールが、見られているかの確認用です。画像と文字だけの短い動画なので、フィードの1投稿あたりの閲覧と比べて、続ける価値があるかを判断してください。
        平均視聴時間は、インサイトの権限があるときだけ取れます。動画の長さは約6秒で、繰り返し再生されると、視聴率が100%を超えることがあります。
      </p>
      <div className="mt-3 grid gap-2 sm:grid-cols-4">
        {stat("投稿(7日 / 28日)", `${reels.count7} / ${reels.count28}本`)}
        {stat("閲覧(28日)", reels.views28.toLocaleString(), `1本あたり ${reels.avgViews28.toLocaleString()}`)}
        {stat("フィード1投稿あたりの閲覧", feed === null ? "–" : feed.toLocaleString(), feed === null ? "比べるフィードの投稿がありません" : `リールは1本あたり ${reels.avgViews28.toLocaleString()}`)}
        {stat("平均視聴時間", reels.avgWatchSec === null ? "–" : `${reels.avgWatchSec}秒`, reels.watchRatePercent === null ? "取れていません" : `動画の長さの${reels.watchRatePercent}%`)}
      </div>
      <div className="mt-3 overflow-x-auto rounded-2xl border border-border bg-surface">
        <table className="w-full min-w-[760px]">
          <thead>
            <tr>
              <th className={TH}>記事</th>
              <th className={TH}>投稿日</th>
              <th className={`${TH} text-right`}>閲覧</th>
              <th className={`${TH} text-right`}>リーチ</th>
              <th className={`${TH} text-right`}>平均視聴(秒)</th>
              <th className={`${TH} text-right`}>いいね</th>
              <th className={`${TH} text-right`}>コメント</th>
              <th className={`${TH} text-right`}>保存</th>
              <th className={`${TH} text-right`}>シェア</th>
            </tr>
          </thead>
          <tbody>
            {reels.recent.map((r) => (
              <tr key={r.externalId} className="border-t border-border">
                <td className={`${TD} max-w-[300px]`}>
                  {r.slug ? (
                    <Link href={contentPath(r.slug)} target="_blank" className="text-accent-dark hover:underline">
                      {r.title}
                    </Link>
                  ) : (
                    r.title
                  )}
                </td>
                <td className={TD}>{r.postedAt ? formatDateTime(r.postedAt) : "–"}</td>
                <td className={`${TD} text-right`}>{r.views.toLocaleString()}</td>
                <td className={`${TD} text-right`}>{r.reach.toLocaleString()}</td>
                <td className={`${TD} text-right`}>{r.avgWatchMs > 0 ? (r.avgWatchMs / 1000).toFixed(1) : "–"}</td>
                <td className={`${TD} text-right`}>{r.likes.toLocaleString()}</td>
                <td className={`${TD} text-right`}>{r.replies.toLocaleString()}</td>
                <td className={`${TD} text-right`}>{r.saves.toLocaleString()}</td>
                <td className={`${TD} text-right`}>{r.shares.toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
