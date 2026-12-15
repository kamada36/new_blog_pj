import { prisma } from "@/lib/prisma";
import { jstTodayKey } from "../dates";
import type { DiscordConfig } from "./config";
import { clip, enforceLimits, FLAG_SILENT, type DiscordMessage } from "./messages";
import { sendOnce, siteBaseUrl, type SendOutcome } from "./notify";
import { getWeeklySettings, nextMondayAfter, weekdayOf, type WeeklySummary } from "@/lib/sns/weekly";
import { addDaysToDateKey } from "@/lib/sns/schedule";
import { getInstagramWeeklySettings, type InstagramWeeklySummary } from "@/lib/instagram/weekly";

// SNS投稿の週次の自動作成(日曜)のお知らせと、承認のリマインド(金曜)を、承認待ちのチャンネルへ送る。
// 承認は管理画面「SNS投稿」で行う(Discordのボタンでは承認しない)。

const COLOR_INFO = 0x3b82f6;
const COLOR_WARN = 0xf59e0b;
const BUTTON_LINK = 5;

function linkRow(siteUrl: string): DiscordMessage["components"] {
  return [{ type: 1, components: [{ type: 2, style: BUTTON_LINK, label: "SNS投稿の管理画面を開く", url: `${siteUrl}/admin/sns/?filter=draft` }] }];
}

function formatRange(start: string, end: string): string {
  return `${start.slice(5).replace("-", "/")}〜${end.slice(5).replace("-", "/")}`;
}

export function buildSnsWeeklyMessage(summary: WeeklySummary, siteUrl: string): DiscordMessage {
  const lines = [
    `**${formatRange(summary.start, summary.end)}** の投稿案を **${summary.scheduled}件** 用意しました(承認待ち **${summary.awaitingApproval}件**)。`,
    "管理画面で内容を確認して、承認してください。承認しなかった案は、投稿日が来ると自動で外れ、投稿されません。",
  ];
  const detail = [
    summary.generatedArticles > 0 ? `新しく投稿文を作った記事: ${summary.generatedArticles}件` : null,
    summary.reused > 0 ? `使い切った文面の再利用(言い回しを変更済み): ${summary.reused}件` : null,
    summary.emptySlots > 0 ? `空いたままの枠: ${summary.emptySlots}件${summary.waiting.length ? `(原因: ${summary.waiting.join("、")})` : ""}` : null,
    ...summary.errors.slice(0, 3),
  ].filter(Boolean);
  if (detail.length) lines.push("", detail.join("\n"));
  return enforceLimits({
    embeds: [{ title: "📅 来週以降のSNS投稿案を作りました", description: lines.join("\n"), color: summary.errors.length ? COLOR_WARN : COLOR_INFO }],
    components: linkRow(siteUrl),
    flags: FLAG_SILENT,
  });
}

export function buildSnsReminderMessage(input: { unapproved: number; firstDate: string | null; nextWeekCount: number; nextWeekStart: string }, siteUrl: string): DiscordMessage {
  const lines: string[] = [];
  if (input.unapproved > 0) {
    lines.push(`承認待ちの投稿案が **${input.unapproved}件** あります${input.firstDate ? `(いちばん早い投稿日: ${input.firstDate})` : ""}。承認しないと、その分は投稿されません。`);
  }
  if (input.nextWeekCount === 0) {
    lines.push(`**${input.nextWeekStart.slice(5).replace("-", "/")}からの週に、投稿の予定がありません。** 自動作成が動いていない可能性があります。管理画面で確認してください。`);
  }
  return enforceLimits({
    embeds: [{ title: "⏰ SNS投稿の承認のお知らせ", description: clip(lines.join("\n"), 900), color: COLOR_WARN }],
    components: linkRow(siteUrl),
    flags: FLAG_SILENT,
  });
}

/** 自動作成の結果を、承認待ちのチャンネルへ送る(狙いの週ごとに1回)。失敗は、アラートで知らせる。 */
export async function sendSnsWeeklyResult(summary: WeeklySummary, config: DiscordConfig, today: string): Promise<SendOutcome | null> {
  if (summary.status === "skipped") return null;
  if (summary.status === "error") {
    return sendOnce({ key: `sns-weekly-error:${today}`, kind: "alert", channel: "alert", message: enforceLimits({ embeds: [{ title: "SNS投稿案の自動作成に失敗しました", description: clip(summary.reason ?? "原因は不明です。", 900), color: 0xef4444 }] }), config });
  }
  if (summary.scheduled === 0 && summary.errors.length === 0 && summary.emptySlots === 0) return null;
  return sendOnce({ key: `sns-weekly:${summary.start}`, kind: "approval", channel: "approval", message: buildSnsWeeklyMessage(summary, siteBaseUrl()), config });
}

/** 金曜に、未承認の案と、来週の予定の有無を知らせる(その日1回まで)。自動作成がオフなら何もしない。 */
export async function sendSnsReminderIfDue(now: Date, config: DiscordConfig): Promise<SendOutcome | null> {
  const today = jstTodayKey(now);
  if (weekdayOf(today) !== 5) return null;
  const settings = await getWeeklySettings();
  if (!settings.enabled) return null;

  const nextWeekStart = nextMondayAfter(today);
  const nextWeekEnd = addDaysToDateKey(nextWeekStart, 6);
  const [unapproved, first, nextWeekCount] = await Promise.all([
    prisma.snsPost.count({ where: { status: "draft", scheduledDate: { gt: today } } }),
    prisma.snsPost.findFirst({ where: { status: "draft", scheduledDate: { gt: today } }, orderBy: { scheduledDate: "asc" }, select: { scheduledDate: true } }),
    prisma.snsPost.count({ where: { status: { not: "skipped" }, scheduledDate: { gte: nextWeekStart, lte: nextWeekEnd } } }),
  ]);
  if (unapproved === 0 && nextWeekCount > 0) return null;
  return sendOnce({
    key: `sns-reminder:${today}`,
    kind: "approval",
    channel: "approval",
    message: buildSnsReminderMessage({ unapproved, firstDate: first?.scheduledDate ?? null, nextWeekCount, nextWeekStart }, siteBaseUrl()),
    config,
  });
}

// ─── Instagram投稿案 ─────────────────────────────────────────────────────

function igLinkRow(siteUrl: string): DiscordMessage["components"] {
  return [{ type: 1, components: [{ type: 2, style: BUTTON_LINK, label: "Instagram投稿の管理画面を開く", url: `${siteUrl}/admin/instagram/` }] }];
}

export function buildInstagramWeeklyMessage(summary: InstagramWeeklySummary, siteUrl: string): DiscordMessage {
  const lines = [
    `**${formatRange(summary.start, summary.end)}** の投稿案を用意しました(承認待ち **${summary.awaitingApproval}件**: 新しく台本を作成 ${summary.created}件、溜まっていた案に日付を予約 ${summary.reservedExisting}件)。`,
    summary.needImages > 0
      ? `**画像がまだ作られていない案が ${summary.needImages}件あります。** 管理画面を開いて「画像をまとめて作る」を押し、内容を確認して承認してください。`
      : "管理画面で内容を確認して、承認してください。",
    "承認した案は、予約した日時に自動で投稿されます。承認しないまま日時を過ぎた案は、投稿されません。",
    ...summary.errors.slice(0, 3),
  ];
  return enforceLimits({
    embeds: [{ title: "📸 Instagramの投稿案を作りました", description: clip(lines.join("\n"), 1800), color: summary.errors.length ? COLOR_WARN : COLOR_INFO }],
    components: igLinkRow(siteUrl),
    flags: FLAG_SILENT,
  });
}

/** Instagramの自動作成の結果を、承認待ちのチャンネルへ送る(狙いの週ごとに1回)。 */
export async function sendInstagramWeeklyResult(summary: InstagramWeeklySummary, config: DiscordConfig, today: string): Promise<SendOutcome | null> {
  if (summary.status === "skipped") return null;
  if (summary.status === "error") {
    return sendOnce({ key: `ig-weekly-error:${today}`, kind: "alert", channel: "alert", message: enforceLimits({ embeds: [{ title: "Instagram投稿案の自動作成に失敗しました", description: clip(summary.reason ?? "原因は不明です。", 900), color: 0xef4444 }] }), config });
  }
  if (summary.created === 0 && summary.reservedExisting === 0 && summary.errors.length === 0) return null;
  return sendOnce({ key: `ig-weekly:${summary.start}`, kind: "approval", channel: "approval", message: buildInstagramWeeklyMessage(summary, siteBaseUrl()), config });
}

/** 金曜に、未承認のInstagram投稿案があれば知らせる(その日1回まで)。自動作成がオフなら何もしない。 */
export async function sendInstagramReminderIfDue(now: Date, config: DiscordConfig): Promise<SendOutcome | null> {
  const today = jstTodayKey(now);
  if (weekdayOf(today) !== 5) return null;
  const settings = await getInstagramWeeklySettings();
  if (!settings.enabled) return null;
  const drafts = await prisma.instagramPost.findMany({ where: { status: "draft", scheduledAt: { gt: now } }, select: { scheduledAt: true, slideUrls: true }, orderBy: { scheduledAt: "asc" } });
  if (drafts.length === 0) return null;
  const needImages = drafts.filter((d) => !Array.isArray(d.slideUrls) || d.slideUrls.length < 2).length;
  const first = drafts[0].scheduledAt;
  const lines = [
    `承認待ちのInstagram投稿案が **${drafts.length}件** あります${first ? `(いちばん早い予定: ${new Date(first.getTime() + 9 * 3600 * 1000).toISOString().slice(5, 16).replace("-", "/").replace("T", " ")})` : ""}。承認しないと、その分は投稿されません。`,
    needImages > 0 ? `画像がまだの案が ${needImages}件あります(「画像をまとめて作る」で作れます)。` : "",
  ].filter(Boolean);
  return sendOnce({
    key: `ig-reminder:${today}`,
    kind: "approval",
    channel: "approval",
    message: enforceLimits({ embeds: [{ title: "⏰ Instagram投稿の承認のお知らせ", description: lines.join("\n"), color: COLOR_WARN }], components: igLinkRow(siteBaseUrl()), flags: FLAG_SILENT }),
    config,
  });
}
