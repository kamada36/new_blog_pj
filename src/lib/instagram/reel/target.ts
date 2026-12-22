import "server-only";
import { deleteFileFromR2 } from "@/lib/r2";
import { prisma } from "@/lib/prisma";
import { scriptRenderHash } from "../hash";
import { resolveRenderOptions, type RenderOptions } from "../options";
import { parseScript, type InstagramScript } from "../script";
import { loadContentSettings } from "../settings";
import { lookFor, type ReelLook } from "./patterns";
import { reelHash } from "./timeline";

// リールの動画づくり・投稿に必要なもの(台本・見た目の設定・ハッシュ)を、リールから読み取る。
// 動画は、元の投稿の台本から作る。台本・見た目の設定・デザインの版のどれかが変われば、ハッシュが変わり、動画は「最新ではない」と判定される。

/** R2のキー。台本・見た目が同じなら同じキーになる(同じ内容を何度作っても、上書きになるだけ) */
export function sceneKey(reelId: string, hash: string, index: number): string {
  const part = lookFor(reelId).pattern.parts[index];
  return `instagram/reel/${reelId}/${hash}-${part.name}.${part.ext}`;
}

/** 完成した動画のR2のキー。build を付けると、作り直すたびに別のキーになる(同じキーだと、CDNの古い動画(別のBGM)が残るため) */
export function videoKeyOf(reelId: string, hash: string, build = ""): string {
  return `instagram/reel/${reelId}/${hash}${build ? `-${build}` : ""}.mp4`;
}

export function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** いまの台本・見た目の設定での、シーン・動画のハッシュ(一覧で「動画が最新か」を判定するために、DBを読まずに計算する) */
export function expectedReelHash(reelId: string, script: InstagramScript, options: RenderOptions): string {
  return reelHash(scriptRenderHash(script, options), lookFor(reelId).key);
}

export interface ReelTarget {
  reel: {
    id: string;
    postId: string;
    status: string;
    videoStatus: string;
    sceneKeys: string[];
    sceneHash: string | null;
    videoHash: string | null;
    videoKey: string | null;
  };
  script: InstagramScript;
  /** リール用に描く設定(「スワイプして…」を出さない) */
  options: RenderOptions;
  /** このリールの見せ方(パターン)と文言(リールのIDから決まる) */
  look: ReelLook;
  /** いまの台本・設定での、シーン・動画のハッシュ */
  hash: string;
  sceneCount: number;
}

export async function loadReelTarget(reelId: string): Promise<ReelTarget> {
  const reel = await prisma.instagramReel.findUnique({
    where: { id: reelId },
    select: {
      id: true,
      postId: true,
      status: true,
      videoStatus: true,
      sceneKeys: true,
      sceneHash: true,
      videoHash: true,
      videoKey: true,
      post: { select: { script: true, article: { select: { author: { select: { snsX: true, snsThreads: true } } } } } },
    },
  });
  if (!reel) throw new Error("リールが見つかりませんでした。");
  const script = parseScript(reel.post.script);
  if (!script) throw new Error("元の投稿の台本の形式が正しくありません。台本から作り直してください。");
  const options = resolveRenderOptions(await loadContentSettings(), reel.post.article.author);
  return {
    reel: { id: reel.id, postId: reel.postId, status: reel.status, videoStatus: reel.videoStatus, sceneKeys: stringList(reel.sceneKeys), sceneHash: reel.sceneHash, videoHash: reel.videoHash, videoKey: reel.videoKey },
    script,
    options: { ...options, reel: true },
    look: lookFor(reel.id),
    hash: expectedReelHash(reel.id, script, options),
    sceneCount: lookFor(reel.id).pattern.parts.length,
  };
}

/** R2のファイルをまとめて消す(消せないものがあっても、他は続ける) */
export async function deleteKeys(keys: (string | null | undefined)[]): Promise<void> {
  await Promise.allSettled(keys.filter((k): k is string => Boolean(k)).map((k) => deleteFileFromR2(k)));
}
