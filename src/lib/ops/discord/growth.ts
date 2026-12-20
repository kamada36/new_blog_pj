import type { DiscordConfig } from "./config";
import { clip, enforceLimits, FLAG_SILENT, type DiscordMessage } from "./messages";
import { sendOnce, siteBaseUrl, type SendOutcome } from "./notify";
import type { GrowthSummary } from "../growth/run";

// 成長のための改善プランを作ったときの知らせ(レポートのチャンネル)。プランの確認・対応は管理画面「運用」で行う。

const COLOR_INFO = 0x3b82f6;
const BUTTON_LINK = 5;
const KIND_LABEL = { position: "順位を上げる余地あり", orphan: "内部リンクが無い" } as const;

export function buildGrowthMessage(summary: GrowthSummary, siteUrl: string): DiscordMessage {
  const lines = [
    `成長のための改善プランを **${summary.created.length}件** 作りました(本文の追記・内部リンクの編集案まで用意済み。承認するまで、記事は変わりません)。`,
    ...summary.created.slice(0, 5).map((c) => `・「${clip(c.title, 36)}」(${KIND_LABEL[c.kind]})`),
    "管理画面で内容を確認して、「選んだ編集を反映する」を押すと、記事に反映されます。",
  ];
  return enforceLimits({
    embeds: [{ title: "🌱 成長のための改善プラン", description: clip(lines.join("\n"), 1800), color: COLOR_INFO }],
    components: [{ type: 1, components: [{ type: 2, style: BUTTON_LINK, label: "改善プランを見る", url: `${siteUrl}/admin/ops/#growth` }] }],
    flags: FLAG_SILENT,
  });
}

/** プランを作った回の知らせを送る(作らなかったときは何もしない。同じプランの組には1回だけ)。 */
export async function sendGrowthResult(summary: GrowthSummary, config: DiscordConfig): Promise<SendOutcome | null> {
  if (summary.created.length === 0) return null;
  return sendOnce({ key: `growth:${summary.created[0].id}`, kind: "weekly-report", channel: "report", message: buildGrowthMessage(summary, siteBaseUrl()), config });
}
