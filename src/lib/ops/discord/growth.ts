import type { DiscordConfig } from "./config";
import { clip, enforceLimits, FLAG_SILENT, type DiscordMessage } from "./messages";
import { sendOnce, siteBaseUrl, type SendOutcome } from "./notify";
import { findFinalEffects, type EffectResult } from "../growth/effect";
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

const VERDICT_TITLE = { improved: "✅ 効果がありました", worse: "⚠️ 表示回数が減りました", flat: "➖ 大きな変化はありません", unclear: "❔ 判断できません" } as const;
const VERDICT_COLOR = { improved: 0x22c55e, worse: 0xf59e0b, flat: 0x6b7280, unclear: 0x6b7280 } as const;

function positionText(p: number | null): string {
  return p === null ? "順位なし" : `平均${p.toFixed(1)}位`;
}

/** 反映から28日たったプランの、効果測定の結果(反映前28日と反映後28日の比較)。 */
export function buildGrowthEffectMessage(item: { title: string; effect: EffectResult }, siteUrl: string): DiscordMessage {
  const { effect } = item;
  const verdict = effect.verdict ?? "unclear";
  const lines = [
    `「${clip(item.title, 40)}」(${effect.appliedDate} に反映)`,
    effect.before && effect.after ? `表示回数: ${effect.before.impressions}回 → ${effect.after.impressions}回 / クリック: ${effect.before.clicks}回 → ${effect.after.clicks}回 / ${positionText(effect.before.position)} → ${positionText(effect.after.position)}` : "",
    effect.note,
    effect.confounded ?? "",
    "※表示が少ないサイトでは、1記事の増減は偶然でも大きくぶれます。判断は、数件分をまとめて見るのがおすすめです。",
  ].filter(Boolean);
  return enforceLimits({
    embeds: [{ title: `📈 改善プランの効果測定: ${VERDICT_TITLE[verdict]}`, description: clip(lines.join("\n"), 1800), color: VERDICT_COLOR[verdict] }],
    components: [{ type: 1, components: [{ type: 2, style: BUTTON_LINK, label: "改善プランを見る", url: `${siteUrl}/admin/ops/#growth` }] }],
    flags: FLAG_SILENT,
  });
}

/** 効果が確定したプラン(反映後28日)の結果を、プランごとに1回だけ送る。送った数を返す。 */
export async function sendGrowthEffects(config: DiscordConfig): Promise<number> {
  let sent = 0;
  for (const item of await findFinalEffects()) {
    const outcome = await sendOnce({ key: `growth-effect:${item.planId}`, kind: "weekly-report", channel: "report", message: buildGrowthEffectMessage(item, siteBaseUrl()), config });
    if (outcome.status === "sent") sent++;
  }
  return sent;
}
