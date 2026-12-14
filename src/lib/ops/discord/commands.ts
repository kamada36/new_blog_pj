import { prisma } from "@/lib/prisma";
import { COLLECT_KIND } from "../collect";
import { readGscCredentials } from "@/lib/seo/gsc";
import { readGa4PropertyId } from "../sources";
import { buildWeeklyReportMessage, siteBaseUrl } from "./notify";
import { askAssistant } from "../assistant/ask";
import { describeActions } from "../assistant/actions";
import { MODE_LABEL, isOptimizeMode, loadOptimizeSettings, updateOptimizeSettings } from "../optimize/settings";
import { describeAiError } from "@/lib/ai/provider";
import { buildAskReply } from "./approval";
import { buildStatus, FLAG_EPHEMERAL, HELP_MESSAGE, enforceLimits, type DiscordMessage } from "./messages";

// スラッシュコマンドの定義と実行。コマンド名は、Discordの決まりで小文字の英数字。説明は日本語でよい。
// 結果は、コマンドを打った本人にだけ見える形(エフェメラル)で返す。

export const COMMAND_DEFINITIONS = [
  { name: "status", description: "運用の状態(最新データ・直近の取り込み・一時停止)を表示します", type: 1 },
  { name: "report", description: "直近7日のレポートを、この場に表示します", type: 1 },
  { name: "pause", description: "自動の変更・投稿を一時停止します(数字の取り込みと通知は続きます)", type: 1 },
  { name: "resume", description: "一時停止を解除します", type: 1 },
  {
    name: "ask",
    description: "運用の数字について質問します(例: 先週より検索クリックが減った記事は?)",
    type: 1,
    options: [{ type: 3, name: "question", description: "質問", required: true, max_length: 500 }],
  },
  {
    name: "mode",
    description: "タイトル・メタの最適化の動作を表示・切り替えます",
    type: 1,
    options: [
      {
        type: 3,
        name: "mode",
        description: "切り替える動作(省略すると、いまの動作を表示)",
        required: false,
        choices: [
          { name: "シャドー(案を記録するだけ)", value: "shadow" },
          { name: "承認制(承認した案だけ変更)", value: "approval" },
          { name: "自動(上限の範囲で自動変更)", value: "auto" },
        ],
      },
    ],
  },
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

export interface CommandOptions {
  question?: string;
  mode?: string;
}

async function runMode(value: string | undefined): Promise<DiscordMessage> {
  if (value !== undefined && !isOptimizeMode(value)) return ephemeral({ content: "動作の指定が正しくありません。" });
  const settings = value === undefined ? await loadOptimizeSettings() : await updateOptimizeSettings({ mode: value });
  return enforceLimits({
    embeds: [
      {
        title: value === undefined ? "🛠 タイトル・メタの最適化の動作" : "🛠 動作を切り替えました",
        description: [`**${MODE_LABEL[settings.mode]}**`, `1週間の案の上限: ${settings.weeklyCap}件${settings.paused ? "\n⏸ 一時停止中です(/resume で解除)" : ""}`].join("\n"),
        color: 0x3b82f6,
      },
    ],
    flags: FLAG_EPHEMERAL,
  });
}

async function runAsk(question: string | undefined): Promise<DiscordMessage> {
  if (!question?.trim()) return ephemeral({ content: "質問を入力してください(例: /ask question:先週より検索クリックが減った記事は?)" });
  try {
    const reply = await askAssistant({ question });
    const { cards, notes } = await describeActions(reply.actions);
    return buildAskReply(reply.answer, cards.map((c) => c.label), notes, siteBaseUrl());
  } catch (error) {
    return ephemeral({ content: `答えを作れませんでした: ${describeAiError(error)}` });
  }
}

/** コマンドを実行して、返信の内容を返す。 */
export async function runCommand(name: CommandName, now: Date = new Date(), options: CommandOptions = {}): Promise<DiscordMessage> {
  switch (name) {
    case "ask":
      return runAsk(options.question);
    case "mode":
      return runMode(options.mode);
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
