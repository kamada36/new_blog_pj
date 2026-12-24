import "server-only";
import { prisma } from "@/lib/prisma";
import { getObjectFromR2, getPublicUrl, listAllR2Objects } from "@/lib/r2";
import { REEL_SECONDS } from "./timeline";

// リールのBGM。音源(商用利用できるもの)は、R2の instagram/bgm/ に置く。動画を組み立てるとき(build.ts)に、その中から1曲をランダムに選んで、動画の音声にする。
// 置き場所をR2にした理由: ①動画の部品・完成品もR2にあり、バックグラウンド関数が、接続情報で直接読める ②Gitに入れない(音源の再配布を避ける。リポジトリが大きくならない)
// ③差し替え・追加に、デプロイが要らない。
// 動画に焼き込むので、投稿の時点で音を変えることはできない(Instagram APIは、完成した動画だけを受け付ける)。

/** 音源を置くR2のフォルダ。確認用に、環境変数 INSTAGRAM_BGM_PREFIX で変えられる(本番の音源に触れずに試すため) */
export function bgmPrefix(): string {
  const raw = process.env.INSTAGRAM_BGM_PREFIX?.trim();
  return raw ? `${raw.replace(/^\/+|\/+$/g, "")}/` : "instagram/bgm/";
}

/** 使える音源の拡張子(ffmpegが読めるもの) */
export const BGM_EXTENSIONS = [".mp3", ".m4a", ".aac", ".wav", ".ogg", ".flac"] as const;
/** これより大きいファイルは、使わない(バックグラウンド関数のメモリ・時間を守る) */
export const BGM_MAX_BYTES = 40 * 1024 * 1024;

export interface BgmTrack {
  key: string;
  /** 表示名(ファイル名から拡張子を除いたもの)。リールに「どのBGMか」を記録するのにも使う */
  name: string;
  size: number;
  url: string;
}

export function isBgmKey(key: string): boolean {
  const lower = key.toLowerCase();
  return key.startsWith(bgmPrefix()) && key.length > bgmPrefix().length && !key.endsWith("/") && BGM_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function bgmNameOf(key: string): string {
  const file = key.slice(key.lastIndexOf("/") + 1);
  const dot = file.lastIndexOf(".");
  return dot > 0 ? file.slice(0, dot) : file;
}

/** R2の音源の一覧(名前順)。大きすぎるファイルは含めない。 */
export async function listBgmTracks(): Promise<BgmTrack[]> {
  const objects = await listAllR2Objects(bgmPrefix());
  return objects
    .filter((o) => isBgmKey(o.key) && o.size > 0 && o.size <= BGM_MAX_BYTES)
    .map((o) => ({ key: o.key, name: bgmNameOf(o.key), size: o.size, url: getPublicUrl(o.key) }))
    .sort((a, b) => a.name.localeCompare(b.name, "ja"));
}

/** 直前に使ったBGM以外から、ランダムに1曲選ぶ(曲が1つだけなら、それを使う)。音源が無ければ null。 */
export function pickBgm<T extends { name: string }>(tracks: T[], lastName: string | null, random: () => number = Math.random): T | null {
  if (tracks.length === 0) return null;
  const others = tracks.length > 1 ? tracks.filter((t) => t.name !== lastName) : tracks;
  const pool = others.length > 0 ? others : tracks;
  return pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))];
}

/**
 * 曲のどこから使うか(秒)。曲の頭は、静かな前奏のことが多いので、最後に動画の長さ(+余裕)が残る範囲で、ランダムに選ぶ。
 * 曲が短ければ、頭から。videoSec は、動画の長さ(秒)。
 */
export function pickStartSec(durationSec: number, random: () => number = Math.random, videoSec: number = REEL_SECONDS): number {
  const room = durationSec - videoSec - 0.5;
  if (!(room > 0)) return 0;
  return Math.round(random() * room * 10) / 10;
}

export interface ChosenBgm {
  name: string;
  data: Buffer;
}

/**
 * このリールの動画に入れるBGMを選んで、中身を取ってくる。入れない(設定がオフ・音源が無い・取得に失敗)ときは null(動画は、無音で作る)。
 * 失敗しても、動画の作成は止めない。
 */
export async function chooseBgm(reelId: string, random: () => number = Math.random): Promise<ChosenBgm | null> {
  try {
    const setting = await prisma.instagramSetting.findUnique({ where: { id: "default" }, select: { reelBgm: true } });
    if (setting && !setting.reelBgm) return null;
    const tracks = await listBgmTracks();
    if (tracks.length === 0) return null;
    const last = await prisma.instagramReel.findFirst({ where: { bgmName: { not: null }, id: { not: reelId } }, orderBy: { updatedAt: "desc" }, select: { bgmName: true } });
    const track = pickBgm(tracks, last?.bgmName ?? null, random);
    if (!track) return null;
    return { name: track.name, data: await getObjectFromR2(track.key) };
  } catch (error) {
    console.error(`[instagram-reel] ${reelId}: BGMを用意できなかったため、無音で作ります:`, error);
    return null;
  }
}
