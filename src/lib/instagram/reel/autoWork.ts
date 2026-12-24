import "server-only";
import { prisma } from "@/lib/prisma";
import type { ReelKind } from "./kinds";

// ストーリー・リールの自動作成で、いま取りかかれる仕事があるかの確認。定期実行の関数が、サイトを呼ぶ前に使う。
// 定期実行の関数に入るため、画像を描く処理(store.ts → assets.tsx)は読み込まない(だから、auto.ts とは別のファイルにしている)。

/** 自動作成の対象にする、投稿からの時間(これより古い投稿は、対象にしない。設定をオンにした直後に、過去の投稿が一斉に動画になるのを防ぐ) */
export const AUTO_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** 自動作成がオンの種別(ストーリーが先。1回の実行で1件だけ進めるとき、この順に見る) */
export async function enabledAutoKinds(): Promise<ReelKind[]> {
  const setting = await prisma.instagramSetting.findUnique({ where: { id: "default" }, select: { storyAuto: true, reelAuto: true, accessToken: true, igUserId: true } });
  if (!setting?.accessToken || !setting.igUserId) return [];
  return [setting.storyAuto ? ("story" as const) : null, setting.reelAuto ? ("reel" as const) : null].filter((k): k is ReelKind => k !== null);
}

/** 自動作成の種別kindで、動画をまだ作っていない、投稿済みの投稿(最近のもの) */
export function postWithoutKind(kind: ReelKind, since: Date) {
  return prisma.instagramPost.findFirst({
    where: { status: "posted", postedAt: { gte: since }, reels: { none: { kind } } },
    orderBy: { postedAt: "asc" },
    select: { id: true },
  });
}

/** 設定がオンで、連携済みで、対象の投稿か、部品を描き直したい動画がある */
export async function hasAutoReelWork(now: Date = new Date()): Promise<boolean> {
  const kinds = await enabledAutoKinds();
  if (kinds.length === 0) return false;
  const since = new Date(now.getTime() - AUTO_LOOKBACK_MS);
  const [interrupted, ...posts] = await Promise.all([
    prisma.instagramReel.findFirst({ where: { auto: true, kind: { in: kinds }, status: "draft", videoStatus: "none", createdAt: { gte: since } }, select: { id: true } }),
    ...kinds.map((kind) => postWithoutKind(kind, since)),
  ]);
  return Boolean(interrupted || posts.some(Boolean));
}
