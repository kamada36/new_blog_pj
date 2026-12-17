import "server-only";
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FADE_SECONDS, REEL_MAX_SECONDS, totalSeconds } from "./timeline";
import { REEL_HEIGHT, REEL_WIDTH } from "./format";

// シーン画像(1080×1920のJPEG)から、リールの動画(MP4)を、ffmpegで組み立てる。
// ffmpeg は npm の ffmpeg-static が持つ実行ファイルを使う(Netlifyでは、バックグラウンド関数に同梱する。netlify.toml の included_files)。
// この関数の中で `import "ffmpeg-static"` はしない: 関数は esbuild で1つのファイルにまとめるため、実行ファイルの場所を、まとめたファイルの位置から探してしまう。
// 代わりに、実行時に、決まった場所から探す(findFfmpeg)。

const FPS = 30;
/** ffmpegの実行時間の上限。バックグラウンド関数は最大15分で、そのうち組み立てに使える時間 */
const FFMPEG_TIMEOUT_MS = 10 * 60 * 1000;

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

function run(binary: string, args: string[]): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(binary, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      // エラーの原因は終わりのほうに出る。長くなりすぎないよう、最後の部分だけ持つ
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("動画の組み立てが時間内に終わりませんでした。"));
    }, FFMPEG_TIMEOUT_MS);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`ffmpeg を起動できませんでした(${error.message})。`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolvePromise();
      else reject(new Error(`ffmpeg が失敗しました(終了コード ${code}): ${stderr.split("\n").slice(-6).join(" ").trim()}`));
    });
  });
}

/**
 * ffmpeg に渡す引数。シーンごとの画像を、指定した秒数ずつ見せ、前後を少し重ねて(クロスフェード)つなぐ。
 * 各シーンの入力は、切り替えの時間ぶん長く取り、次のシーンが始まる位置(offset)を、前のシーンまでの長さの合計にする。
 * 音声は、無音のAAC。Instagramが音声のない動画を弾くことがないよう、念のため付ける(BGMは、あとで差し替えられる)。
 */
export function ffmpegArgs(imagePaths: string[], seconds: number[], outputPath: string): string[] {
  if (imagePaths.length !== seconds.length || imagePaths.length === 0) throw new Error("シーンの数が合っていません。");
  const total = totalSeconds(seconds);
  const args: string[] = ["-y", "-hide_banner", "-loglevel", "error"];
  imagePaths.forEach((path, i) => {
    args.push("-loop", "1", "-framerate", String(FPS), "-t", String(seconds[i] + FADE_SECONDS), "-i", path);
  });
  args.push("-f", "lavfi", "-t", String(total), "-i", "anullsrc=channel_layout=stereo:sample_rate=44100");

  const filters = imagePaths.map((_, i) => `[${i}:v]scale=${REEL_WIDTH}:${REEL_HEIGHT},setsar=1,format=yuv420p[v${i}]`);
  let last = "v0";
  let offset = 0;
  for (let i = 1; i < imagePaths.length; i++) {
    offset += seconds[i - 1];
    const out = `x${i}`;
    filters.push(`[${last}][v${i}]xfade=transition=fade:duration=${FADE_SECONDS}:offset=${offset.toFixed(2)}[${out}]`);
    last = out;
  }
  // シーンが1つだけのときは、つなぐ必要がない
  args.push("-filter_complex", filters.join(";"), "-map", `[${last}]`, "-map", `${imagePaths.length}:a`);
  args.push(
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-profile:v", "high", "-pix_fmt", "yuv420p", "-r", String(FPS),
    "-c:a", "aac", "-b:a", "96k", "-ar", "44100",
    "-t", String(total), "-movflags", "+faststart",
    outputPath
  );
  return args;
}

/** シーン画像(JPEG)と各シーンの長さから、MP4を組み立てる。長さ(秒)も返す。 */
export async function buildReelVideo(scenes: Buffer[], seconds: number[]): Promise<{ video: Buffer; durationSec: number }> {
  const durationSec = totalSeconds(seconds);
  if (durationSec > REEL_MAX_SECONDS + 1) throw new Error(`動画が長すぎます(${durationSec}秒)。`);
  const binary = await usableFfmpeg();
  const dir = await mkdtemp(join(tmpdir(), "reel-"));
  try {
    const imagePaths = await Promise.all(
      scenes.map(async (scene, i) => {
        const path = join(dir, `scene-${String(i).padStart(2, "0")}.jpg`);
        await writeFile(path, scene);
        return path;
      })
    );
    const output = join(dir, "reel.mp4");
    await run(binary, ffmpegArgs(imagePaths, seconds, output));
    return { video: await readFile(output), durationSec };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
