import { prisma } from "@/lib/prisma";
import { addDays, jstTodayKey } from "./dates";
import { readDiscordConfig } from "./discord/config";
import { sendAlertOnce, sendWeeklyReportIfDue } from "./discord/notify";
import type { CollectResult } from "./collect";

// 取り込みが終わったあとの通知。Discordが未設定なら、何もしない(DBも触らない)。
//   - 取り込み自体の失敗、片方のデータ源(Search Console / GA4)だけの失敗 → アラート(同じ内容は1日1通まで)
//   - 最新データが数日以上更新されていない → アラート(1日1通まで)
//   - 今週の週次レポートがまだなら送る(週1通まで)
// 通知に失敗しても、取り込みの結果には影響させない(呼び出し側で例外を握りつぶす)。

/** 最新のデータがこの日数より古ければ「更新が止まっている」とみなす(Search Consoleの遅れは2〜3日) */
const STALE_DAYS = 4;

const SOURCE_NAME = { gsc: "Search Console", ga4: "GA4", instagram: "Instagram" } as const;

export async function notifyAfterCollect(runId: string, now: Date = new Date()): Promise<void> {
  const config = readDiscordConfig();
  if (!config.botToken || !config.reportChannel) return;

  const run = await prisma.opsRun.findUnique({ where: { id: runId } });
  if (!run) return;
  const today = jstTodayKey(now);

  if (run.status === "error") {
    await sendAlertOnce(`collect-failed:${today}`, "データの取り込みに失敗しました", run.errorMessage ?? "原因は不明です。管理画面の「運用」で、取り込みの履歴を確認してください。", config);
    return;
  }

  const result = run.result as unknown as CollectResult | null;
  for (const source of ["gsc", "ga4", "instagram"] as const) {
    const summary = result?.[source];
    if (summary?.status === "error") {
      await sendAlertOnce(`source-error:${source}:${today}`, `${SOURCE_NAME[source]}のデータを取得できませんでした`, summary.reason ?? "原因は不明です。", config);
    }
  }

  const latest = (await prisma.opsMetricDaily.aggregate({ _max: { date: true } }))._max.date;
  if (latest && latest < addDays(today, -STALE_DAYS)) {
    await sendAlertOnce(`stale-data:${today}`, "データの更新が止まっています", `最新のデータは ${latest} です(${STALE_DAYS}日以上前)。Search Console・GA4の設定を確認してください。`, config);
  }

  await sendWeeklyReportIfDue(now, config);
}
