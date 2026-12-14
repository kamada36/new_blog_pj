import { prisma } from "@/lib/prisma";
import { addDays, isoWeekKey, jstTodayKey } from "../dates";
import { loadNearMissQueries, loadOpsReport } from "../report";
import { loadOptimizeOverview } from "../optimize/overview";
import { loadSocialReport } from "../social/report";
import { postChannelMessage } from "./api";
import { readDiscordConfig, type DiscordConfig } from "./config";
import { buildAlert, buildNoDataReport, buildTestMessage, buildWeeklyReport, type DiscordMessage } from "./messages";

// Discordへの通知の送信。同じ key の通知は1回しか送らない(OpsNotification に成功を記録して判定する)ため、
// 定期実行が何回呼ばれても、再取り込みで何度終わっても、週次レポートやアラートが重複しない。
// 送信に失敗しても、取り込み自体は失敗させない(呼び出し側で例外を握りつぶす・失敗は記録に残す)。

export type SendOutcome =
  | { status: "sent"; key: string }
  | { status: "duplicate"; key: string }
  | { status: "skipped"; reason: string }
  | { status: "failed"; key: string; error: string };

/** 公開サイトのURL(リンクに使う)。末尾の / は除く。 */
export function siteBaseUrl(env: Record<string, string | undefined> = process.env): string {
  return (env.NEXT_PUBLIC_SITE_URL ?? "").replace(/\/+$/, "");
}

interface SendOptions {
  key: string;
  kind: "weekly-report" | "alert" | "test" | "approval";
  channel: "report" | "alert" | "approval";
  message: DiscordMessage;
  config?: DiscordConfig;
  /** true なら、すでに送った key でも、もう一度送る(手動の「今すぐ送る」用) */
  force?: boolean;
}

/** key で重複を防ぎながら、チャンネルへ送る。 */
export async function sendOnce(options: SendOptions): Promise<SendOutcome> {
  const config = options.config ?? readDiscordConfig();
  const channelId = options.channel === "alert" ? config.alertChannel : options.channel === "approval" ? config.approvalChannel : config.reportChannel;
  if (!config.botToken || !channelId) return { status: "skipped", reason: "Discordの投稿先(DISCORD_BOT_TOKEN・チャンネルID)が未設定です。" };

  if (!options.force) {
    const done = await prisma.opsNotification.findUnique({ where: { key: options.key }, select: { ok: true } });
    if (done?.ok) return { status: "duplicate", key: options.key };
  }
  try {
    await postChannelMessage(config, channelId, options.message);
    await prisma.opsNotification.upsert({
      where: { key: options.key },
      update: { ok: true, error: null, channel: channelId, sentAt: new Date() },
      create: { key: options.key, kind: options.kind, channel: channelId, ok: true },
    });
    return { status: "sent", key: options.key };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await prisma.opsNotification
      .upsert({
        where: { key: options.key },
        update: { ok: false, error: message.slice(0, 500), channel: channelId, sentAt: new Date() },
        create: { key: options.key, kind: options.kind, channel: channelId, ok: false, error: message.slice(0, 500) },
      })
      .catch(() => undefined);
    return { status: "failed", key: options.key, error: message };
  }
}

/** 週次レポートの本文を作る(直近7日を前の7日と比べる + 惜しいクエリは直近28日)。データが無ければ、その旨のメッセージ。 */
export async function buildWeeklyReportMessage(): Promise<DiscordMessage> {
  const siteUrl = siteBaseUrl();
  const [report, setting] = await Promise.all([loadOpsReport({ windowDays: 7, articleLimit: 50 }), prisma.opsSetting.findUnique({ where: { id: "default" } })]);
  if (!report.latest) return buildNoDataReport(siteUrl);
  const [nearMiss, social, optimize] = await Promise.all([loadNearMissQueries({ start: addDays(report.latest, -27), end: report.latest }, 5), loadSocialReport(), loadOptimizeOverview()]);
  return buildWeeklyReport({ report, nearMiss, siteUrl, paused: setting?.paused ?? false, social, optimize });
}

/**
 * 今週(ISO週・日本時間)の週次レポートがまだなら送る。取り込みが終わるたびに呼ばれ、週に1通だけ送る。
 * 月曜の取り込みが失敗しても、成功した次の日に補える(週の途中で初めて設定したときも、最初の取り込みで1通届く)。
 */
export async function sendWeeklyReportIfDue(now: Date = new Date(), config?: DiscordConfig): Promise<SendOutcome> {
  const key = `weekly-report:${isoWeekKey(jstTodayKey(now))}`;
  const resolved = config ?? readDiscordConfig();
  // 送り先が未設定なら、レポートの集計(DBへの問い合わせ)もしない
  if (!resolved.botToken || !resolved.reportChannel) return { status: "skipped", reason: "Discordの投稿先(DISCORD_BOT_TOKEN・チャンネルID)が未設定です。" };
  const done = await prisma.opsNotification.findUnique({ where: { key }, select: { ok: true } });
  if (done?.ok) return { status: "duplicate", key };
  return sendOnce({ key, kind: "weekly-report", channel: "report", message: await buildWeeklyReportMessage(), config: resolved });
}

/** 異常の通知。key に日付などを含めて、同じ内容を1日(または1回)に1通までにする。 */
export async function sendAlertOnce(key: string, title: string, description: string, config?: DiscordConfig): Promise<SendOutcome> {
  return sendOnce({ key: `alert:${key}`, kind: "alert", channel: "alert", message: buildAlert(title, description, siteBaseUrl()), config });
}

export async function sendTestMessage(config?: DiscordConfig): Promise<SendOutcome> {
  return sendOnce({ key: `test:${Date.now()}`, kind: "test", channel: "report", message: buildTestMessage(siteBaseUrl()), config, force: true });
}

/** 手動で、今すぐ週次レポートを送る(重複防止の対象にしない)。 */
export async function sendWeeklyReportNow(config?: DiscordConfig): Promise<SendOutcome> {
  return sendOnce({ key: `weekly-report-manual:${Date.now()}`, kind: "weekly-report", channel: "report", message: await buildWeeklyReportMessage(), config, force: true });
}
