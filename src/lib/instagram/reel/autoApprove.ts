import "server-only";
import { prisma } from "@/lib/prisma";
import { pickAutoReelTime } from "./autoSchedule";

// 自動作成したストーリー・リールの、動画ができたあとの自動承認。動画の組み立て(build.ts。Netlifyのバックグラウンド関数)の最後から呼ぶ。
// 承認と同じく、投稿予定の日時を付けて「承認済み」にする(あとは、定期実行が、予定の時刻に投稿する)。
// 自動作成の設定(種別ごと)がオフになっていたら(作っている間に切られたとき)、承認しない(承認待ちのまま残す)。

/** 自動作成のストーリー・リールを承認する。承認したら、予定の日時を返す(承認しなかったら null)。 */
export async function autoApproveReel(reelId: string, now: Date = new Date()): Promise<Date | null> {
  const [reel, setting] = await Promise.all([
    prisma.instagramReel.findUnique({ where: { id: reelId }, select: { kind: true, auto: true, status: true, videoStatus: true, videoUrl: true, post: { select: { postedAt: true } } } }),
    prisma.instagramSetting.findUnique({ where: { id: "default" }, select: { storyAuto: true, storyDelayHours: true, reelAuto: true, reelDelayHours: true } }),
  ]);
  if (!reel || !reel.auto || reel.status !== "draft" || reel.videoStatus !== "ready" || !reel.videoUrl) return null;
  const story = reel.kind === "story";
  if (!(story ? setting?.storyAuto : setting?.reelAuto)) return null;
  const delayHours = (story ? setting?.storyDelayHours : setting?.reelDelayHours) ?? 3;
  const scheduledAt = pickAutoReelTime({ postedAt: reel.post.postedAt ?? now, delayHours, now });
  const res = await prisma.instagramReel.updateMany({
    where: { id: reelId, status: "draft", videoStatus: "ready" },
    data: { status: "approved", scheduledAt, errorMessage: null, attempts: 0 },
  });
  return res.count > 0 ? scheduledAt : null;
}
