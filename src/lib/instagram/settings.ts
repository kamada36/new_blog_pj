import "server-only";
import { prisma } from "@/lib/prisma";
import { fetchAccount, InstagramApiError, refreshAccessToken } from "./api";
import { DEFAULT_TIME_FRAME, DEFAULT_WEEKDAYS, parseTimeFrame, parseWeekdays, stringifyWeekdays, type IgTimeFrame } from "./format";
import type { InstagramContentSettings } from "./options";

// Instagram連携の設定(投稿する曜日・時間帯)と、アクセストークンの保管・自動更新。
// トークンは画面に出さない(connected かどうか・アカウント名・期限だけを、画面用に返す)。

const DAY_MS = 24 * 60 * 60 * 1000;
/** 長期トークンの有効日数(Meta公式: 60日) */
const TOKEN_LIFETIME_DAYS = 60;
/** 期限までこの日数を切ったら、更新する */
const REFRESH_WHEN_DAYS_LEFT = 20;

async function loadRow() {
  return prisma.instagramSetting.upsert({ where: { id: "default" }, update: {}, create: { id: "default" } });
}

type SettingRow = Awaited<ReturnType<typeof loadRow>>;

/** DBの行から、画面・描画で使う設定(空の項目は空の文字列)を取り出す。 */
function contentOf(row: SettingRow): InstagramContentSettings {
  return {
    aiModel: row.aiModel ?? "",
    xHandle: row.xHandle ?? "",
    threadsHandle: row.threadsHandle ?? "",
    showSocials: row.showSocials,
    coverFont: row.coverFont ?? "",
    ctaHeadline: row.ctaHeadline ?? "",
    ctaPill: row.ctaPill ?? "",
    ctaHost: row.ctaHost ?? "",
    recapTitle: row.recapTitle ?? "",
    recapNote: row.recapNote ?? "",
    footerText: row.footerText ?? "",
    captionGuide: row.captionGuide ?? "",
  };
}

/** スライド・キャプションの設定(画像を描く・台本を作るときに読む)。 */
export async function loadContentSettings(): Promise<InstagramContentSettings> {
  return contentOf(await loadRow());
}

/** スライド・キャプションの設定を保存する。空の文字列は「標準を使う」(NULL)として保存する。 */
export async function saveContentSettings(input: InstagramContentSettings): Promise<void> {
  const orNull = (v: string) => (v.trim() ? v.trim() : null);
  const data = {
    aiModel: orNull(input.aiModel),
    xHandle: orNull(input.xHandle),
    threadsHandle: orNull(input.threadsHandle),
    showSocials: input.showSocials,
    coverFont: orNull(input.coverFont),
    ctaHeadline: orNull(input.ctaHeadline),
    ctaPill: orNull(input.ctaPill),
    ctaHost: orNull(input.ctaHost),
    recapTitle: orNull(input.recapTitle),
    recapNote: orNull(input.recapNote),
    footerText: orNull(input.footerText),
    // 案内文は、改行を含むため、前後の空白だけを整える
    captionGuide: input.captionGuide.trim() ? input.captionGuide.replace(/\r\n?/g, "\n").trim() : null,
  };
  await prisma.instagramSetting.upsert({ where: { id: "default" }, update: data, create: { id: "default", ...data } });
}

export interface InstagramSettingsView {
  weekdays: number[];
  frame: IgTimeFrame;
  connected: boolean;
  username: string | null;
  tokenExpiresAt: Date | null;
  /** スライド・キャプションの設定 */
  content: InstagramContentSettings;
}

/** 画面用の設定(トークンは含めない)。保存された値が壊れていれば、初期値に戻して返す。 */
export async function getInstagramSettings(): Promise<InstagramSettingsView> {
  const row = await loadRow();
  return {
    weekdays: parseWeekdays(row.weekdays) ?? parseWeekdays(DEFAULT_WEEKDAYS)!,
    frame: parseTimeFrame(row.timeFrame) ?? parseTimeFrame(DEFAULT_TIME_FRAME)!,
    connected: Boolean(row.accessToken && row.igUserId),
    username: row.igUsername,
    tokenExpiresAt: row.tokenExpiresAt,
    content: contentOf(row),
  };
}

export async function saveInstagramSchedule(weekdays: number[], frame: IgTimeFrame): Promise<void> {
  await prisma.instagramSetting.upsert({
    where: { id: "default" },
    update: { weekdays: stringifyWeekdays(weekdays), timeFrame: `${frame.start}-${frame.end}` },
    create: { id: "default", weekdays: stringifyWeekdays(weekdays), timeFrame: `${frame.start}-${frame.end}` },
  });
}

/** 貼り付けられたトークンでアカウントを確認し、連携を保存する。無効なトークンは例外(InstagramApiError)。 */
export async function connectInstagram(rawToken: string): Promise<{ username: string; accountType: string }> {
  const token = rawToken.trim();
  if (!/^[\w.-]{20,}$/.test(token)) throw new Error("アクセストークンの形式が正しくありません。コピーした文字列に、空白や改行が入っていないか確認してください。");
  const account = await fetchAccount(token);
  const now = new Date();
  const data = {
    igUserId: account.userId,
    igUsername: account.username,
    accessToken: token,
    // ダッシュボードで発行した長期トークンは60日有効。発行直後に貼り付ける前提で、ここから60日とする
    tokenExpiresAt: new Date(now.getTime() + TOKEN_LIFETIME_DAYS * DAY_MS),
    tokenRefreshedAt: now,
  };
  await prisma.instagramSetting.upsert({ where: { id: "default" }, update: data, create: { id: "default", ...data } });
  return { username: account.username, accountType: account.accountType };
}

export async function disconnectInstagram(): Promise<void> {
  await prisma.instagramSetting.updateMany({
    where: { id: "default" },
    data: { igUserId: null, igUsername: null, accessToken: null, tokenExpiresAt: null, tokenRefreshedAt: null },
  });
}

export interface InstagramConnection {
  userId: string;
  token: string;
}

/** 投稿に使う接続情報。未連携・期限切れなら例外。 */
export async function requireConnection(): Promise<InstagramConnection> {
  const row = await loadRow();
  if (!row.accessToken || !row.igUserId) throw new Error("Instagramが連携されていません。管理画面のInstagramページで、アクセストークンを登録してください。");
  if (row.tokenExpiresAt && row.tokenExpiresAt.getTime() < Date.now()) {
    throw new Error("Instagramのアクセストークンの期限が切れています。管理画面のInstagramページで、新しいトークンを登録し直してください。");
  }
  return { userId: row.igUserId, token: row.accessToken };
}

/**
 * 期限が近いトークンを更新する(投稿の確認のたびに呼ぶ。更新は発行から24時間以上たっていないとできない)。
 * 失敗しても例外にしない(次の機会に再試行する。本当に切れたときは、投稿時のエラーで気づける)。
 */
export async function refreshTokenIfNeeded(now: Date = new Date()): Promise<"refreshed" | "skipped" | "failed"> {
  const row = await loadRow();
  if (!row.accessToken || !row.tokenExpiresAt) return "skipped";
  if (row.tokenExpiresAt.getTime() - now.getTime() > REFRESH_WHEN_DAYS_LEFT * DAY_MS) return "skipped";
  if (row.tokenRefreshedAt && now.getTime() - row.tokenRefreshedAt.getTime() < DAY_MS) return "skipped";
  try {
    const refreshed = await refreshAccessToken(row.accessToken);
    await prisma.instagramSetting.update({
      where: { id: "default" },
      data: { accessToken: refreshed.accessToken, tokenExpiresAt: new Date(now.getTime() + refreshed.expiresInSec * 1000), tokenRefreshedAt: now },
    });
    console.log("[instagram] アクセストークンを更新しました。");
    return "refreshed";
  } catch (error) {
    console.error("[instagram] アクセストークンの更新に失敗しました:", error instanceof InstagramApiError ? error.message : error);
    return "failed";
  }
}
