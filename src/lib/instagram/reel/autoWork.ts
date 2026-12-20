import "server-only";
import { prisma } from "@/lib/prisma";

// リールの自動作成で、いま取りかかれる仕事があるかの確認。定期実行の関数が、サイトを呼ぶ前に使う。
// 定期実行の関数に入るため、画像を描く処理(store.ts → assets.tsx)は読み込まない(だから、auto.ts とは別のファイルにしている)。

/** 自動作成の対象にする、投稿からの時間(これより古い投稿は、対象にしない。設定をオンにした直後に、過去の投稿が一斉にリールになるのを防ぐ) */
export const AUTO_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** 設定がオンで、連携済みで、対象の投稿か、部品を描き直したいリールがある */
export async function hasAutoReelWork(now: Date = new Date()): Promise<boolean> {
  const setting = await prisma.instagramSetting.findUnique({ where: { id: "default" }, select: { reelAuto: true, accessToken: true, igUserId: true } });
  if (!setting?.reelAuto || !setting.accessToken || !setting.igUserId) return false;
  const since = new Date(now.getTime() - AUTO_LOOKBACK_MS);
  const [post, interrupted] = await Promise.all([
    prisma.instagramPost.findFirst({ where: { status: "posted", postedAt: { gte: since }, reel: null }, select: { id: true } }),
    prisma.instagramReel.findFirst({ where: { auto: true, status: "draft", videoStatus: "none", createdAt: { gte: since } }, select: { id: true } }),
  ]);
  return Boolean(post || interrupted);
}
