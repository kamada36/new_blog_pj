import "server-only";
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { cpus, freemem, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { REEL_HEIGHT, REEL_WIDTH } from "./format";
import { REEL_SECONDS } from "./timeline";

// 告知リールの部品の画像(表紙・ポップアップ・案内・キラキラ)から、動画(MP4)を、ffmpegで組み立てる。
// ffmpeg は npm の ffmpeg-static が持つ実行ファイルを使う(Netlifyでは、バックグラウンド関数に同梱する。netlify.toml の included_files)。
// この関数の中で `import "ffmpeg-static"` はしない: 関数は esbuild で1つのファイルにまとめるため、実行ファイルの場所を、まとめたファイルの位置から探してしまう。
// 代わりに、実行時に、決まった場所から探す(findFfmpeg)。
//
// 動画は、表紙をゆっくりズームさせ、その上に、ポップアップ・キラキラ・案内を、動きをつけて重ねたもの(約6秒、180フレーム)。
// 以前の、複数のシーンをつなぐ方式(1000フレーム超)より、処理が軽い。

const FPS = 30;
/** 組み立ての時間の上限(バックグラウンド関数は最大15分)。手元では、CPU1コアでも数秒〜10秒ほどで終わるので、これを超えるのは異常 */
const BUILD_TIMEOUT_MS = 4 * 60 * 1000;
/**
 * ffmpegが使うスレッド数。指定しないと、ffmpeg(x264)は、サーバーの全コアに合わせて大量のスレッドを作る。
 * Netlifyの関数は、見かけ上のコア数は多いのに、使えるCPUは少ないため、スレッドが奪い合いになって極端に遅くなり、メモリも使い切りやすい。
 * 少数に固定する(環境変数 FFMPEG_THREADS で変えられる)。
 */
const THREADS = Math.max(1, Number.parseInt(process.env.FFMPEG_THREADS ?? "", 10) || 2);

const BINARY_NAME = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";

/** ffmpegの実行ファイルの場所の候補(環境変数 → このプロセスの作業場所 → Netlify(Lambda)の関数の場所) */
function ffmpegCandidates(): string[] {
  const roots = [process.cwd(), process.env.LAMBDA_TASK_ROOT, "/var/task"].filter((v): v is string => Boolean(v));
  return [process.env.FFMPEG_PATH, ...roots.map((root) => resolve(root, "node_modules", "ffmpeg-static", BINARY_NAME))].filter((v): v is string => Boolean(v));
}

function exists(path: string): boolean {
  try {
    accessSync(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export function findFfmpeg(): string {
  const found = ffmpegCandidates().find(exists);
  if (!found) {
    throw new Error(`動画を作るための ffmpeg が見つかりません(探した場所: ${ffmpegCandidates().join(", ")})。サーバーの設定を確認してください。`);
  }
  return found;
}

/** 実行できる状態の ffmpeg の場所。実行ファイルに実行の権限が付いていないとき(関数のzipに含めた場合など)は、一時の場所へコピーして付ける。 */
async function usableFfmpeg(): Promise<string> {
  const path = findFfmpeg();
  if (process.platform === "win32") return path;
  try {
    accessSync(path, constants.X_OK);
    return path;
  } catch {
    const copy = join(tmpdir(), `ffmpeg-${process.pid}`);
    if (!exists(copy)) await copyFile(path, copy);
    await chmod(copy, 0o755);
    return copy;
  }
}

/** ffmpegの標準エラーの末尾から、直近の進み具合(frame=… fps=… time=…)を取り出す */
function progressOf(stderr: string): string {
  const last = stderr.split(/[\r\n]+/).filter((line) => line.includes("frame=")).pop();
  return last ? last.replace(/\s+/g, " ").trim() : "出力なし";
}

function run(binary: string, args: string[], options: { cwd: string; timeoutMs: number; label: string }): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(binary, args, { cwd: options.cwd, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      // エラーの原因は終わりのほうに出る。長くなりすぎないよう、最後の部分だけ持つ
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`動画の組み立てが時間内に終わりませんでした(${options.label}。進み具合: ${progressOf(stderr)})。`));
    }, options.timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`ffmpeg を起動できませんでした(${error.message})。`));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolvePromise();
      else reject(new Error(`ffmpeg が失敗しました(${options.label}。終了コード ${code ?? "なし"}${signal ? `・シグナル ${signal}` : ""}): ${stderr.split(/[\r\n]+/).slice(-6).join(" ").trim()}`));
    });
  });
}

// ─── 動きの設計 ─────────────────────────────────────────────────────────

/** ポップアップの大きさ(部品の画像に対する倍率)と、画面の中の位置(中心。px)。上端は、Instagramの上のボタンに重ならないよう、約270pxより下 */
const BADGE = { scale: 0.6, x: 790, y: 440 };
/** 案内の中心の高さ(px)。表紙の下の帯の上 */
const HINT_Y = 1575;
/** キラキラ: 中心の位置(px)・大きさ(部品の画像に対する倍率)・瞬きのずれ(位相) */
const STARS = [
  { x: 270, y: 380, size: 0.7, phase: 0 },
  { x: 1010, y: 330, size: 0.5, phase: 1.7 },
  { x: 960, y: 760, size: 0.6, phase: 3.1 },
  { x: 150, y: 700, size: 0.4, phase: 4.4 },
];
/** ポップアップが出る時刻(秒)と、案内が出る時刻 */
const BADGE_AT = 0.5;
const HINT_AT = 1.6;

/**
 * ポップアップの大きさの倍率(時刻 t の式)。BADGE_AT まで0 → 0.3秒で1.18倍まで急に大きく → 0.2秒で1倍に戻る(弾む) → その後は、ゆっくり脈打つ。
 * ffmpeg の式の中の , は、式全体を単引用符で囲んで渡す(引数をそのまま渡すので、シェルの引用は要らない)。
 */
const POP = `if(lt(t,${BADGE_AT}),0,if(lt(t,${BADGE_AT + 0.3}),(t-${BADGE_AT})/0.3*1.18,if(lt(t,${BADGE_AT + 0.5}),1.18-0.18*(t-${BADGE_AT + 0.3})/0.2,1+0.035*sin(2*PI*(t-${BADGE_AT + 0.5})*1.5))))`;

/** ffmpeg のフィルタ(動きの定義)。入力: 0=表紙(1枚) 1=ポップアップ 2=案内 3=キラキラ */
export function teaserFilter(): string {
  const parts: string[] = [];
  // 表紙: 6秒かけて、6%だけゆっくり拡大する。元の画像を先に大きくしておくと、動きがなめらかになる(画素の丸めによる、ちらつきを防ぐ)
  parts.push(
    `[0:v]scale=${REEL_WIDTH * 3}:${REEL_HEIGHT * 3}:flags=bicubic,zoompan=z='1+0.06*on/${REEL_SECONDS * FPS - 1}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${REEL_SECONDS * FPS}:s=${REEL_WIDTH}x${REEL_HEIGHT}:fps=${FPS},format=yuv420p[bg]`
  );
  // ポップアップ: 出る時刻に、弾みながら大きくなり、その後は、少し揺れる
  parts.push(
    `[1:v]format=rgba,rotate=a='if(lt(t,${BADGE_AT}),0,0.045*sin(2*PI*1.3*(t-${BADGE_AT})))':c=none,scale=w='max(2,round(iw*${BADGE.scale}*${POP}))':h='max(2,round(ih*${BADGE.scale}*${POP}))':eval=frame[badge]`
  );
  parts.push(`[bg][badge]overlay=x='${BADGE.x}-w/2':y='${BADGE.y}-h/2+if(gt(t,${BADGE_AT + 0.5}),12*sin(2*PI*(t-${BADGE_AT + 0.5})*1.2),0)':eval=frame[v1]`);
  // 案内: 少しあとで、ふわっと現れ、ゆっくり上下に揺れる
  parts.push(`[2:v]format=rgba,fade=t=in:st=${HINT_AT}:d=0.4:alpha=1[hint]`);
  parts.push(`[v1][hint]overlay=x='(W-w)/2':y='${HINT_Y}-h/2+6*sin(2*PI*t*1.5)':eval=frame[v2]`);
  // キラキラ: ポップアップが出たあと、位置ごとにずらして、大きくなったり小さくなったりを繰り返す
  parts.push(`[3:v]split=${STARS.length}${STARS.map((_, i) => `[s${i}]`).join("")}`);
  let last = "v2";
  STARS.forEach((star, i) => {
    const k = `gte(t,${BADGE_AT})*${star.size}*max(0,sin(2*PI*0.9*t+${star.phase}))`;
    parts.push(`[s${i}]format=rgba,scale=w='max(2,round(iw*${k}))':h='max(2,round(ih*${k}))':eval=frame[st${i}]`);
    parts.push(`[${last}][st${i}]overlay=x='${star.x}-w/2':y='${star.y}-h/2':eval=frame[v${i + 3}]`);
    last = `v${i + 3}`;
  });
  parts.push(`[${last}]format=yuv420p[vout]`);
  return parts.join(";");
}

/** 動画を作る ffmpeg の引数(部品の画像は、同じフォルダの base.jpg・badge.png・hint.png・star.png) */
export function teaserArgs(output: string): string[] {
  const loop = (file: string) => ["-loop", "1", "-framerate", String(FPS), "-t", String(REEL_SECONDS), "-i", file];
  return [
    // -stats: 進み具合(frame=…)を標準エラーに出す。時間切れ・失敗のときの原因調べに使う
    "-y", "-hide_banner", "-loglevel", "error", "-stats",
    "-filter_threads", String(THREADS), "-filter_complex_threads", "1",
    "-i", "base.jpg",
    ...loop("badge.png"), ...loop("hint.png"), ...loop("star.png"),
    // 音声は、無音のAAC。Instagramが音声のない動画を弾くことがないよう、念のため付ける(BGMは、あとで差し替えられる)
    "-f", "lavfi", "-t", String(REEL_SECONDS), "-i", "anullsrc=channel_layout=stereo:sample_rate=44100",
    "-filter_complex", teaserFilter(), "-map", "[vout]", "-map", "4:a",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-threads", String(THREADS), "-profile:v", "high", "-pix_fmt", "yuv420p", "-r", String(FPS),
    "-c:a", "aac", "-b:a", "96k", "-ar", "44100", "-shortest", "-t", String(REEL_SECONDS), "-movflags", "+faststart",
    output,
  ];
}

export interface TeaserParts {
  base: Buffer;
  badge: Buffer;
  hint: Buffer;
  star: Buffer;
}

/** 部品の画像から、告知リールのMP4を組み立てる。長さ(秒)も返す。 */
export async function buildTeaserVideo(parts: TeaserParts): Promise<{ video: Buffer; durationSec: number }> {
  const binary = await usableFfmpeg();
  // 原因調べのために、動かす環境(見かけのコア数・メモリ・スレッド数)を残す
  console.log(`[instagram-reel] ffmpeg: ${binary} / コア数 ${cpus().length}, 空きメモリ ${Math.round(freemem() / 1048576)}MB, スレッド ${THREADS}`);
  const dir = await mkdtemp(join(tmpdir(), "reel-"));
  const startedAt = Date.now();
  try {
    await Promise.all([
      writeFile(join(dir, "base.jpg"), parts.base),
      writeFile(join(dir, "badge.png"), parts.badge),
      writeFile(join(dir, "hint.png"), parts.hint),
      writeFile(join(dir, "star.png"), parts.star),
    ]);
    await run(binary, teaserArgs("reel.mp4"), { cwd: dir, timeoutMs: BUILD_TIMEOUT_MS, label: "告知リールの組み立て" });
    console.log(`[instagram-reel] 組み立て: ${Date.now() - startedAt}ms`);
    return { video: await readFile(join(dir, "reel.mp4")), durationSec: REEL_SECONDS };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
