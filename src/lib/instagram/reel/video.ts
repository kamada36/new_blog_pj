import "server-only";
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { cpus, freemem, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FADE_SECONDS, REEL_MAX_SECONDS, totalSeconds } from "./timeline";

// シーン画像(1080×1920のJPEG)から、リールの動画(MP4)を、ffmpegで組み立てる。
// ffmpeg は npm の ffmpeg-static が持つ実行ファイルを使う(Netlifyでは、バックグラウンド関数に同梱する。netlify.toml の included_files)。
// この関数の中で `import "ffmpeg-static"` はしない: 関数は esbuild で1つのファイルにまとめるため、実行ファイルの場所を、まとめたファイルの位置から探してしまう。
// 代わりに、実行時に、決まった場所から探す(findFfmpeg)。
//
// 組み立て方: 動画全体を1回のffmpegで作ると、静止している間も、毎フレーム全画面の処理が走り、CPUの少ないサーバー(Netlifyの関数)では何分もかかった。
// そこで、「静止している区間」と「シーンの切り替え(クロスフェード、約0.4秒)」を別々の短いクリップとして作り、最後に、再エンコードせずにつなぐ。
// 静止区間は、同じ画面を繰り返すだけなので、とても軽い。どの段階で止まったかも、分かる。

const FPS = 30;
/** 1つのクリップを作る時間の上限。静止区間は、手元では1秒以下で終わる */
const STEP_TIMEOUT_MS = 90 * 1000;
/** 組み立て全体の上限(バックグラウンド関数は最大15分で、そのうち、動画の組み立てに使える時間) */
const TOTAL_TIMEOUT_MS = 8 * 60 * 1000;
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

// ─── 組み立ての計画 ─────────────────────────────────────────────────────

/** 動画を作るための、短いクリップ。hold = 1つのシーンを静止して見せる、fade = 2つのシーンのクロスフェード */
export type Clip = { kind: "hold"; scene: number; frames: number } | { kind: "fade"; from: number; to: number; frames: number };

/**
 * 動画の計画: シーンの画像と、各シーンの長さから、クリップの並びを決める。フレーム数で数える(クリップをつないで、全体のずれを出さないため)。
 * 最初のシーンは、そのまま始まり、次のシーンへは、切り替えのクリップで移る。切り替えのぶんは、次のシーンの長さから引く
 * (全体の長さは、各シーンの長さの合計 + 最後の切り替えのぶん = totalSeconds)。
 */
export function planClips(seconds: number[]): Clip[] {
  const fade = Math.round(FADE_SECONDS * FPS);
  const frames = seconds.map((s) => Math.round(s * FPS));
  const clips: Clip[] = [{ kind: "hold", scene: 0, frames: frames[0] }];
  for (let i = 1; i < seconds.length; i++) {
    clips.push({ kind: "fade", from: i - 1, to: i, frames: fade });
    // 切り替えの0.4秒は、このシーンの長さに含める。ただし最後のシーンだけは、全体の末尾にも余韻を持たせるため、引かない
    clips.push({ kind: "hold", scene: i, frames: Math.max(1, frames[i] - (i === seconds.length - 1 ? 0 : fade)) });
  }
  return clips;
}

const ENCODE_ARGS = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-threads", String(THREADS), "-profile:v", "high", "-pix_fmt", "yuv420p", "-r", String(FPS), "-an", "-video_track_timescale", "15360"];
const COMMON_ARGS = ["-y", "-hide_banner", "-loglevel", "error", "-stats"];
/** 静止画の入力は、毎フレーム読み込まない(低いレートで読み、fps フィルタで30fpsに増やす)。画像のデコードを、30分の1にできる */
const LOOP_INPUT = ["-loop", "1", "-framerate", "5"];
const NORMALIZE = `fps=${FPS},format=yuv420p,setsar=1`;

/** 1つのクリップを作る ffmpeg の引数(画像は、同じフォルダの scene-NN.jpg) */
export function clipArgs(clip: Clip, output: string): string[] {
  const scene = (i: number) => `scene-${String(i).padStart(2, "0")}.jpg`;
  if (clip.kind === "hold") {
    return [...COMMON_ARGS, ...LOOP_INPUT, "-i", scene(clip.scene), "-vf", NORMALIZE, "-frames:v", String(clip.frames), ...ENCODE_ARGS, output];
  }
  const filter = `[0:v]${NORMALIZE}[a];[1:v]${NORMALIZE}[b];[a][b]xfade=transition=fade:duration=${FADE_SECONDS}:offset=0[v]`;
  return [
    ...COMMON_ARGS,
    "-filter_threads", String(THREADS), "-filter_complex_threads", "1",
    ...LOOP_INPUT, "-i", scene(clip.from),
    ...LOOP_INPUT, "-i", scene(clip.to),
    "-filter_complex", filter, "-map", "[v]", "-frames:v", String(clip.frames), ...ENCODE_ARGS, output,
  ];
}

/**
 * クリップをつなぐ ffmpeg の引数。映像は再エンコードしない(コピー)。
 * 音声は、無音のAAC。Instagramが音声のない動画を弾くことがないよう、念のため付ける(BGMは、あとで差し替えられる)。
 */
export function concatArgs(listFile: string, output: string): string[] {
  return [
    ...COMMON_ARGS,
    "-f", "concat", "-safe", "0", "-i", listFile,
    "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100",
    "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-b:a", "96k", "-shortest", "-movflags", "+faststart",
    output,
  ];
}

/** シーン画像(JPEG)と各シーンの長さから、MP4を組み立てる。長さ(秒)も返す。 */
export async function buildReelVideo(scenes: Buffer[], seconds: number[]): Promise<{ video: Buffer; durationSec: number }> {
  if (scenes.length !== seconds.length || scenes.length === 0) throw new Error("シーンの数が合っていません。");
  const durationSec = totalSeconds(seconds);
  if (durationSec > REEL_MAX_SECONDS + 1) throw new Error(`動画が長すぎます(${durationSec}秒)。`);
  const binary = await usableFfmpeg();
  // 原因調べのために、動かす環境(見かけのコア数・メモリ・スレッド数)を残す
  console.log(`[instagram-reel] ffmpeg: ${binary} / コア数 ${cpus().length}, 空きメモリ ${Math.round(freemem() / 1048576)}MB, スレッド ${THREADS}`);
  const dir = await mkdtemp(join(tmpdir(), "reel-"));
  const startedAt = Date.now();
  try {
    await Promise.all(scenes.map((scene, i) => writeFile(join(dir, `scene-${String(i).padStart(2, "0")}.jpg`), scene)));

    const clips = planClips(seconds);
    const names: string[] = [];
    for (const [index, clip] of clips.entries()) {
      const left = TOTAL_TIMEOUT_MS - (Date.now() - startedAt);
      if (left <= 0) throw new Error(`動画の組み立てが時間内に終わりませんでした(${index}/${clips.length}個めで、全体の上限を超えました)。`);
      const name = `clip-${String(index).padStart(2, "0")}.mp4`;
      const label = `クリップ ${index + 1}/${clips.length}(${clip.kind === "hold" ? `シーン${clip.scene + 1}の静止` : `シーン${clip.from + 1}→${clip.to + 1}の切り替え`})`;
      const t = Date.now();
      await run(binary, clipArgs(clip, name), { cwd: dir, timeoutMs: Math.min(STEP_TIMEOUT_MS, left), label });
      console.log(`[instagram-reel] ${label}: ${Date.now() - t}ms`);
      names.push(name);
    }

    await writeFile(join(dir, "list.txt"), names.map((n) => `file '${n}'`).join("\n") + "\n");
    await run(binary, concatArgs("list.txt", "reel.mp4"), { cwd: dir, timeoutMs: Math.min(STEP_TIMEOUT_MS, Math.max(10_000, TOTAL_TIMEOUT_MS - (Date.now() - startedAt))), label: "クリップのつなぎ合わせ" });
    return { video: await readFile(join(dir, "reel.mp4")), durationSec };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
