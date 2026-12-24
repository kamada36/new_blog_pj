import "server-only";
import { prisma } from "@/lib/prisma";
import { getPublicUrl, putObjectToR2 } from "@/lib/r2";
import { autoApproveReel } from "./autoApprove";
import { chooseBgm } from "./bgm";
import { deleteKeys, loadReelTarget, videoKeyOf } from "./target";
import { buildSummaryVideo, buildTeaserVideo } from "./video";

// 動画の組み立て(ffmpeg)。Netlifyのバックグラウンド関数(最大15分)から呼ぶ。部品の画像(ストーリーは表紙・ポップアップなど、リールは見出し・各項目など)は、store.ts が先に作ってR2に置いておく。

const FETCH_TIMEOUT_MS = 30_000;

async function downloadScene(key: string): Promise<Buffer> {
  const url = getPublicUrl(key);
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), cache: "no-store" });
  if (!res.ok) throw new Error(`部品の画像を取得できませんでした(HTTP ${res.status}): ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

/** 「作成中」のリールの動画を組み立てて、R2へ置き、完成として記録する。失敗したら、理由を記録する(例外は投げない)。 */
export async function executeVideoBuild(reelId: string): Promise<void> {
  const startedAt = Date.now();
  try {
    const target = await loadReelTarget(reelId);
    if (target.reel.videoStatus !== "building") {
      console.warn(`[instagram-reel] ${reelId}: 作成中ではないため、何もしません(${target.reel.videoStatus})。`);
      return;
    }
    if (target.reel.sceneHash !== target.hash || target.reel.sceneKeys.length !== target.sceneCount) {
      throw new Error("部品の画像が最新ではありません。「動画を作り直す」を、もう一度押してください。");
    }

    const bodies = await Promise.all(target.reel.sceneKeys.map(downloadScene));
    const parts = Object.fromEntries(target.plan.parts.map((p, i) => [p.name, bodies[i]]));
    const bgm = await chooseBgm(reelId);
    const { video, durationSec, bgmUsed } = target.plan.layout
      ? await buildSummaryVideo(target.plan.layout, parts, bgm?.data)
      : await buildTeaserVideo(target.plan.look!.pattern, parts, bgm?.data);
    const key = videoKeyOf(reelId, target.hash, Date.now().toString(36));
    await putObjectToR2(key, video, "video/mp4", "public, max-age=31536000, immutable");

    const done = await prisma.instagramReel.updateMany({
      where: { id: reelId, videoStatus: "building" },
      data: {
        videoStatus: "ready",
        videoHash: target.hash,
        videoKey: key,
        videoUrl: getPublicUrl(key),
        coverUrl: getPublicUrl(target.reel.sceneKeys[0]),
        durationSec,
        bgmName: bgmUsed && bgm ? bgm.name : null,
        videoError: null,
      },
    });
    if (done.count > 0 && target.reel.videoKey && target.reel.videoKey !== key) await deleteKeys([target.reel.videoKey]);
    // 自動作成のストーリー・リールは、ここで自動承認する(投稿の予定は、設定した、フィード投稿の何時間か後)。失敗しても、動画の完成は取り消さない(承認待ちのまま残り、画面から承認できる)
    if (done.count > 0) {
      const scheduledAt = await autoApproveReel(reelId).catch((error) => {
        console.error(`[instagram-reel] ${reelId}: 自動承認に失敗しました:`, error);
        return null;
      });
      if (scheduledAt) console.log(`[instagram-reel] ${reelId}: 自動で承認しました(投稿予定 ${scheduledAt.toISOString()})`);
    }
    console.log(`[instagram-reel] ${reelId}: ${target.reel.kind}の動画を作りました(${Math.round((Date.now() - startedAt) / 100) / 10}秒, ${durationSec}秒の動画, BGM: ${bgmUsed && bgm ? bgm.name : "なし"}, ${Math.round(video.length / 1024)}KB)`);
  } catch (error) {
    console.error(`[instagram-reel] ${reelId}: 動画の作成に失敗しました:`, error);
    const message = error instanceof Error ? error.message : "動画の作成に失敗しました。";
    await prisma.instagramReel
      .updateMany({ where: { id: reelId, videoStatus: "building" }, data: { videoStatus: "error", videoError: message.slice(0, 500) } })
      .catch(() => undefined);
  }
}
