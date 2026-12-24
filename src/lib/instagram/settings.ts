import "server-only";
import { prisma } from "@/lib/prisma";
import { fetchAccount } from "./api";
import { DEFAULT_TIME_FRAME, DEFAULT_WEEKDAYS, parseTimeFrame, parseWeekdays, stringifyWeekdays, type IgTimeFrame } from "./format";
import type { InstagramContentSettings } from "./options";
import { normalizeDelayHours } from "./reel/autoSchedule";

// Instagram連携の設定(投稿する曜日・時間帯)と、アクセストークンの保管。
// トークンは画面に出さない(connected かどうか・アカウント名・期限だけを、画面用に返す)。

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
  /** ストーリー・リールの自動作成の設定 */
  reel: ReelAutoSettings;
}

export interface ReelAutoSettings {
  /** ストーリー(告知動画): フィード投稿のあと、自動で作って投稿するか・何時間後に投稿するか */
  story: { auto: boolean; delayHours: number };
  /** リール(投稿の内容をまとめた動画): 同上。shareToFeed は、リールをフィードにも表示するか */
  reel: { auto: boolean; delayHours: number; shareToFeed: boolean };
  /** 動画(ストーリー・リールの両方)に、BGM(R2の instagram/bgm/ の音源から、ランダム)を付けるか */
  bgm: boolean;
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
    reel: {
      story: { auto: row.storyAuto, delayHours: normalizeDelayHours(row.storyDelayHours) },
      reel: { auto: row.reelAuto, delayHours: normalizeDelayHours(row.reelDelayHours), shareToFeed: row.reelShareToFeed },
      bgm: row.reelBgm,
    },
  };
}

export async function saveReelAutoSettings(input: ReelAutoSettings): Promise<void> {
  const data = {
    storyAuto: input.story.auto,
    storyDelayHours: normalizeDelayHours(input.story.delayHours),
    reelAuto: input.reel.auto,
    reelDelayHours: normalizeDelayHours(input.reel.delayHours),
    reelShareToFeed: input.reel.shareToFeed,
    reelBgm: input.bgm,
  };
  await prisma.instagramSetting.upsert({ where: { id: "default" }, update: data, create: { id: "default", ...data } });
}

export async function saveInstagramSchedule(weekdays: number[], frame: IgTimeFrame): Promise<void> {
  await prisma.instagramSetting.upsert({
    where: { id: "default" },
    update: { weekdays: stringifyWeekdays(weekdays), timeFrame: `${frame.start}-${frame.end}` },
    create: { id: "default", weekdays: stringifyWeekdays(weekdays), timeFrame: `${frame.start}-${frame.end}` },
  });
}

/** 貼り付けられたトークンでアカウントを確認し、連携を保存する。無効なトークンは例外(InstagramApiError)。 */
export async function connectInstagram(rawToken: string): Promise<{ username: string }> {
  const token = rawToken.trim();
  if (!/^[\w.-]{20,}$/.test(token)) throw new Error("アクセストークンの形式が正しくありません。コピーした文字列に、空白や改行が入っていないか確認してください。");
  const account = await fetchAccount(token);
  const now = new Date();
  const data = {
    igUserId: account.userId,
    igUsername: account.username,
    accessToken: token,
    // ダッシュボードで「有効期限なし」を選んだシステムユーザートークンを使う。期限は持たない(NULL)
    tokenExpiresAt: null,
    tokenRefreshedAt: now,
  };
  await prisma.instagramSetting.upsert({ where: { id: "default" }, update: data, create: { id: "default", ...data } });
  return { username: account.username };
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
