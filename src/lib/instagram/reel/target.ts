import "server-only";
import { deleteFileFromR2 } from "@/lib/r2";
import { prisma } from "@/lib/prisma";
import { scriptRenderHash } from "../hash";
import { resolveRenderOptions, type RenderOptions } from "../options";
import { parseScript, type InstagramScript } from "../script";
import { loadContentSettings } from "../settings";
import { reelKindOf, type ReelKind } from "./kinds";
import { lookFor, type ReelLook, type ReelPartSpec } from "./patterns";
import { summaryLayoutOf, type SummaryLayout } from "./summary";
import { REEL_SECONDS, reelHash, summaryHash } from "./timeline";

// ストーリー・リールの動画づくり・投稿に必要なもの(台本・見た目の設定・部品の一覧・ハッシュ)を、リールの行から読み取る。
// 動画は、元の投稿の台本から作る。台本・見た目の設定・デザインの版のどれかが変われば、ハッシュが変わり、動画は「最新ではない」と判定される。

/** R2のキー。台本・見た目が同じなら同じキーになる(同じ内容を何度作っても、上書きになるだけ) */
export function sceneKey(reelId: string, hash: string, part: ReelPartSpec): string {
  return `instagram/reel/${reelId}/${hash}-${part.name}.${part.ext}`;
}

/** 完成した動画のR2のキー。build を付けると、作り直すたびに別のキーになる(同じキーだと、CDNの古い動画(別のBGM)が残るため) */
export function videoKeyOf(reelId: string, hash: string, build = ""): string {
  return `instagram/reel/${reelId}/${hash}${build ? `-${build}` : ""}.mp4`;
}

export function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** 種別ごとの、部品の一覧・動画の見せ方。ストーリーはリールのIDから決まるパターン、リールは台本の項目数で決まる配置 */
export interface ReelPlan {
  kind: ReelKind;
  /** 描く部品(先頭は、必ず cover) */
  parts: ReelPartSpec[];
  /** ストーリーの見せ方(パターンと文言) */
  look: ReelLook | null;
  /** リールの配置 */
  layout: SummaryLayout | null;
  /** 動画の長さ(秒) */
  durationSec: number;
}

export function planOf(kind: ReelKind, reelId: string, script: InstagramScript): ReelPlan {
  if (kind === "story") {
    const look = lookFor(reelId);
    return { kind, parts: look.pattern.parts, look, layout: null, durationSec: REEL_SECONDS };
  }
  const layout = summaryLayoutOf(script);
  return { kind, parts: layout.parts, look: null, layout, durationSec: layout.durationSec };
}

/** いまの台本・見た目の設定での、シーン・動画のハッシュ(一覧で「動画が最新か」を判定するために、DBを読まずに計算する) */
export function expectedReelHash(reelId: string, kind: ReelKind, script: InstagramScript, options: RenderOptions): string {
  const renderHash = scriptRenderHash(script, options);
  const plan = planOf(kind, reelId, script);
  return plan.layout ? summaryHash(renderHash, plan.layout) : reelHash(renderHash, plan.look!.key);
}

export interface ReelTarget {
  reel: {
    id: string;
    postId: string;
    kind: ReelKind;
    status: string;
    videoStatus: string;
    sceneKeys: string[];
    sceneHash: string | null;
    videoHash: string | null;
    videoKey: string | null;
  };
  script: InstagramScript;
  /** 描く設定(リール用に、「スワイプして…」を出さない) */
  options: RenderOptions;
  /** 部品の一覧・見せ方(ストーリーはパターン、リールは配置) */
  plan: ReelPlan;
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
      kind: true,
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
  const kind = reelKindOf(reel.kind);
  const plan = planOf(kind, reel.id, script);
  return {
    reel: { id: reel.id, postId: reel.postId, kind, status: reel.status, videoStatus: reel.videoStatus, sceneKeys: stringList(reel.sceneKeys), sceneHash: reel.sceneHash, videoHash: reel.videoHash, videoKey: reel.videoKey },
    script,
    options: { ...options, reel: true },
    plan,
    hash: expectedReelHash(reel.id, kind, script, options),
    sceneCount: plan.parts.length,
  };
}

/** R2のファイルをまとめて消す(消せないものがあっても、他は続ける) */
export async function deleteKeys(keys: (string | null | undefined)[]): Promise<void> {
  await Promise.allSettled(keys.filter((k): k is string => Boolean(k)).map((k) => deleteFileFromR2(k)));
}
