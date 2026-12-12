import { prisma } from "@/lib/prisma";
import { COLLECT_KIND } from "../collect";
import { readGscCredentials } from "@/lib/seo/gsc";
import { readGa4PropertyId } from "../sources";
import { buildWeeklyReportMessage, siteBaseUrl } from "./notify";
import { buildStatus, FLAG_EPHEMERAL, HELP_MESSAGE, enforceLimits, type DiscordMessage } from "./messages";

// スラッシュコマンドの定義と実行。コマンド名は、Discordの決まりで小文字の英数字。説明は日本語でよい。
// 結果は、コマンドを打った本人にだけ見える形(エフェメラル)で返す。

export const COMMAND_DEFINITIONS = [
  { name: "status", description: "運用の状態(最新データ・直近の取り込み・一時停止)を表示します", type: 1 },
  { name: "report", description: "直近7日のレポートを、この場に表示します", type: 1 },
  { name: "pause", description: "自動の変更・投稿を一時停止します(数字の取り込みと通知は続きます)", type: 1 },
  { name: "resume", description: "一時停止を解除します", type: 1 },
  { name: "help", description: "使えるコマンドを表示します", type: 1 },
] as const;

export type CommandName = (typeof COMMAND_DEFINITIONS)[number]["name"];

export function isCommandName(value: unknown): value is CommandName {
  return COMMAND_DEFINITIONS.some((c) => c.name === value);
}

function ephemeral(message: DiscordMessage): DiscordMessage {
  // 本人にだけ見える返信にする(「通知音を鳴らさない」は、返信には不要)
  return { ...message, flags: FLAG_EPHEMERAL };
}

async function setPaused(paused: boolean): Promise<DiscordMessage> {
  await prisma.opsSetting.upsert({ where: { id: "default" }, update: { paused }, create: { id: "default", paused } });
  return enforceLimits({
    embeds: [
      {
        title: paused ? "⏸ 自動の変更・投稿を一時停止しました" : "▶ 一時停止を解除しました",
        description: paused
          ? "数字の取り込みと通知は続きます。再開するときは `/resume` を使ってください。"
          : "自動の変更・投稿が有効になりました。",
        color: paused ? 0xe74c3c : 0x16a34a,
      },
    ],
    flags: FLAG_EPHEMERAL,
  });
}

/** コマンドを実行して、返信の内容を返す。 */
export async function runCommand(name: CommandName, now: Date = new Date()): Promise<DiscordMessage> {
  switch (name) {
    case "help":
      return HELP_MESSAGE;
    case "pause":
      return setPaused(true);
    case "resume":
      return setPaused(false);
    case "report":
      return ephemeral(await buildWeeklyReportMessage());
    case "status": {
      const [latest, lastRun, setting] = await Promise.all([
        prisma.opsMetricDaily.aggregate({ _max: { date: true } }),
        prisma.opsRun.findFirst({ where: { kind: COLLECT_KIND }, orderBy: { startedAt: "desc" } }),
        prisma.opsSetting.findUnique({ where: { id: "default" } }),
      ]);
      return buildStatus({
        latest: latest._max.date ?? null,
        paused: setting?.paused ?? false,
        lastRun: lastRun ? { startedAt: lastRun.startedAt, status: lastRun.status, trigger: lastRun.trigger, errorMessage: lastRun.errorMessage } : null,
        gscConfigured: readGscCredentials().credentials !== null,
        ga4Configured: readGa4PropertyId() !== null,
        siteUrl: siteBaseUrl(),
        now,
      });
    }
  }
}
