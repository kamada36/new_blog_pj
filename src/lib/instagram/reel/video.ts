import "server-only";
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { cpus, freemem, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pickStartSec } from "./bgm";
import { REEL_HEIGHT, REEL_WIDTH } from "./format";
import type { PatternId, ReelPartSpec, ReelPattern } from "./patterns";
import { REEL_SECONDS } from "./timeline";

// 告知リールの部品の画像(表紙・文字・ステッカーなど。パターンごとに違う)から、動画(MP4)を、ffmpegで組み立てる。
// ffmpeg は npm の ffmpeg-static が持つ実行ファイルを使う(Netlifyでは、バックグラウンド関数に同梱する。netlify.toml の included_files)。
// この関数の中で `import "ffmpeg-static"` はしない: 関数は esbuild で1つのファイルにまとめるため、実行ファイルの場所を、まとめたファイルの位置から探してしまう。
// 代わりに、実行時に、決まった場所から探す(findFfmpeg)。
//
// 動画は、表紙をゆっくりズームさせ、その上に、文字・ステッカーなどを、動きをつけて重ねたもの(約6秒、180フレーム)。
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
// パターンごとに、部品の画像を、ffmpegのフィルタで動かして重ねる。位置は、すべて画面の中心(px)で書く。
// 文字は、キャラクターの顔に被らないよう、表紙の上の余白(COVER_TOP より上。上端は、Instagramの上のボタンに重ならない約270pxより下)に置く。

/** 弾みながら現れる大きさの倍率(時刻 t の式)。s まで0 → 0.22秒で over 倍まで急に大きく → 0.18秒で1倍に戻る。式の中の , は、式全体を単引用符で囲んで渡す */
const pop = (s: number, over = 1.15) =>
  `if(lt(t,${s}),0,if(lt(t,${s + 0.22}),(t-${s})/0.22*${over},if(lt(t,${s + 0.4}),${over}-${(over - 1).toFixed(2)}*(t-${s + 0.22})/0.18,1)))`;
/** 大きさの倍率の式 k で、部品の画像を拡大縮小する(毎フレーム) */
const scaleBy = (k: string) => `scale=w='max(2,round(iw*${k}))':h='max(2,round(ih*${k}))':eval=frame`;
/** 時刻 s から d 秒かけて、ふわっと現れる(透明度) */
const fadeIn = (s: number, d: number) => `fade=t=in:st=${s}:d=${d}:alpha=1`;

/** 表紙(背景)を、6秒かけて、ゆっくり少しだけ拡大する。元の画像を先に大きくしておくと、動きがなめらかになる(画素の丸めによる、ちらつきを防ぐ) */
function slowZoom(input: string, amount: number): string {
  return `[${input}]scale=${REEL_WIDTH * 3}:${REEL_HEIGHT * 3}:flags=bicubic,zoompan=z='1+${amount}*on/${REEL_SECONDS * FPS - 1}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${REEL_SECONDS * FPS}:s=${REEL_WIDTH}x${REEL_HEIGHT}:fps=${FPS},format=yuv420p`;
}

/** 動画に使う部品(入力の順)。スクラップブック風は、表紙をカードの中に入れているので、表紙(cover)は動画には使わない */
export function videoParts(pattern: ReelPattern): ReelPartSpec[] {
  return pattern.id === "scrap" ? pattern.parts.filter((p) => p.name !== "cover") : pattern.parts;
}

/** ffmpeg のフィルタ(動きの定義)。入力は、videoParts の順(0始まり) */
export function teaserFilter(id: PatternId): string {
  switch (id) {
    case "marker":
      // 入力: 0=表紙 1=手書きの見出し 2=手書きのメモ(矢印つき)。コマ撮りのように、傾きが0.14秒ごとに入れ替わる
      return [
        `${slowZoom("0:v", 0.03)}[bg]`,
        `[1:v]format=rgba,rotate=a='0.028*(mod(floor(t*7),2)*2-1)':c=none,${scaleBy(pop(0.5, 1.2))}[h]`,
        `[bg][h]overlay=x='(W-w)/2':y='380-h/2':eval=frame[v1]`,
        `[2:v]format=rgba,${fadeIn(1.7, 0.3)},rotate=a='0.03*(mod(floor(t*7+3),2)*2-1)':c=none[n]`,
        `[v1][n]overlay=x='(W-w)/2':y='565-h/2+if(gt(t,2),6*abs(sin(2*PI*t*1.3)),0)':eval=frame,format=yuv420p[vout]`,
      ].join(";");
    case "sticker":
      // 入力: 0=表紙 1=大きなステッカー 2=小さなステッカー。少し傾けて、ゆっくり揺れる
      return [
        `${slowZoom("0:v", 0.03)}[bg]`,
        `[1:v]format=rgba,rotate=a='if(lt(t,0.5),0,0.03*sin(2*PI*1.0*(t-0.5)))':c=none,${scaleBy(pop(0.5, 1.12))}[s1]`,
        `[bg][s1]overlay=x='(W-w)/2':y='385-h/2':eval=frame[v1]`,
        `[2:v]format=rgba,rotate=a='if(lt(t,1.3),0,0.025*sin(2*PI*0.9*(t-1.3)))':c=none,${scaleBy(pop(1.3, 1.1))}[s2]`,
        `[v1][s2]overlay=x='(W-w)/2':y='515-h/2':eval=frame,format=yuv420p[vout]`,
      ].join(";");
    case "scrap": {
      // 入力: 0=台紙 1=表紙のカード 2=付箋(1行目だけ) 3=付箋(全文) 4=ラベル。
      // カードが上から落ちて弾み → 付箋が、ぺたっと貼られて揺れ、1行目が書かれたあとに2行目が書き足され → ラベルが、横から勢いよく入って、揺れて落ち着く。
      // 貼ったあとも、紙がそよぐように、少しずつ揺れる(コマ撮りのように、傾きが0.17秒ごとに、ごくわずかに入れ替わる)。
      const swing = (s: number) => `if(lt(t,${s}),0,0.10*exp(-3*(t-${s}))*sin(2*PI*2*(t-${s}))+0.012*(mod(floor(t*6),2)*2-1))`;
      const slap = "(if(lt(t,1.2),0,if(lt(t,1.4),1.5-0.5*(t-1.2)/0.2,1)))";
      const second = "(if(lt(t,1.55),0,1+0.07*max(0,1-(t-1.55)/0.2)))";
      const labelX = "735-w/2+450*pow(max(0,1-(t-1.9)/0.45),2)+if(gt(t,2.35),16*exp(-7*(t-2.35))*sin(2*PI*3*(t-2.35)),0)";
      return [
        `[0:v]format=yuv420p[bg]`,
        `[1:v]format=rgba[card]`,
        `[bg][card]overlay=x='(W-w)/2':y='430-1300*pow(max(0,1-t/0.6),2)-if(gt(t,0.6),26*exp(-9*(t-0.6))*abs(sin(2*PI*2.2*(t-0.6))),0)':eval=frame[v1]`,
        `[2:v]format=rgba,rotate=a='${swing(1.2)}':c=none,${scaleBy(slap)}[n1]`,
        `[v1][n1]overlay=x='255-w/2':y='430-h/2':eval=frame:enable='between(t,1.2,1.55)'[v2]`,
        `[3:v]format=rgba,rotate=a='${swing(1.2)}':c=none,${scaleBy(second)}[n2]`,
        `[v2][n2]overlay=x='255-w/2':y='430-h/2':eval=frame:enable='gte(t,1.55)'[v3]`,
        `[4:v]format=rgba,${fadeIn(1.9, 0.25)},rotate=a='if(lt(t,1.9),0,0.03*sin(2*PI*0.8*t)+0.01*(mod(floor(t*6+2),2)*2-1))':c=none[l]`,
        `[v3][l]overlay=x='${labelX}':y='455-h/2':eval=frame,format=yuv420p[vout]`,
      ].join(";");
    }
  }
}

/** BGMの音源を置くファイル名(拡張子は付けない。ffmpegは、中身から形式を判断する) */
const BGM_FILE = "bgm.audio";

/**
 * BGMの音声のフィルタ。音源ごとの音量の差をそろえ(loudnorm。Instagramの標準的な音量に近い -14 LUFS)、頭は0.2秒、終わりは0.9秒かけて、音を出し入れする。
 * 入力の音声は、曲の途中から、動画の長さぶんだけ切り出したもの(teaserArgs の -ss / -t)。
 */
export function bgmFilter(index: number): string {
  return `[${index}:a]aformat=channel_layouts=stereo,loudnorm=I=-14:TP=-1.5:LRA=11,afade=t=in:st=0:d=0.2,afade=t=out:st=${REEL_SECONDS - 0.9}:d=0.9,apad[aout]`;
}

/** 動画を作る ffmpeg の引数(部品の画像は、同じフォルダの「名前.拡張子」)。bgm があれば、音声はBGM(曲の startSec 秒目から)、無ければ無音 */
export function teaserArgs(pattern: ReelPattern, output: string, bgm?: { startSec: number }): string[] {
  const parts = videoParts(pattern);
  const loop = (p: ReelPartSpec) => ["-loop", "1", "-framerate", String(FPS), "-t", String(REEL_SECONDS), "-i", `${p.name}.${p.ext}`];
  const audioInput = bgm
    ? ["-ss", String(bgm.startSec), "-t", String(REEL_SECONDS), "-i", BGM_FILE]
    : // 音声は、無音のAAC。Instagramが音声のない動画を弾くことがないよう、念のため付ける
      ["-f", "lavfi", "-t", String(REEL_SECONDS), "-i", "anullsrc=channel_layout=stereo:sample_rate=44100"];
  return [
    // -stats: 進み具合(frame=…)を標準エラーに出す。時間切れ・失敗のときの原因調べに使う
    "-y", "-hide_banner", "-loglevel", "error", "-stats",
    "-filter_threads", String(THREADS), "-filter_complex_threads", "1",
    ...parts.flatMap(loop),
    ...audioInput,
    "-filter_complex", bgm ? `${teaserFilter(pattern.id)};${bgmFilter(parts.length)}` : teaserFilter(pattern.id), "-map", "[vout]", "-map", bgm ? "[aout]" : `${parts.length}:a`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-threads", String(THREADS), "-profile:v", "high", "-pix_fmt", "yuv420p", "-r", String(FPS),
    "-c:a", "aac", "-b:a", "96k", "-ar", "44100", "-shortest", "-t", String(REEL_SECONDS), "-movflags", "+faststart",
    output,
  ];
}

/** 音源の長さ(秒)。ffprobe が無いので、ffmpeg -i の表示(Duration: 00:02:31.45)から読む。読めなければ null */
function probeDuration(binary: string, cwd: string): Promise<number | null> {
  return new Promise((resolvePromise) => {
    const child = spawn(binary, ["-hide_banner", "-i", BGM_FILE], { cwd, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(0, 6000);
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    const done = () => {
      clearTimeout(timer);
      const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
      resolvePromise(m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null);
    };
    child.on("error", done);
    child.on("close", done);
  });
}

/**
 * 部品の画像から、告知リールのMP4を組み立てる。parts は、部品の名前 → 画像。長さ(秒)も返す。
 * bgm(音源の中身)があれば、曲のランダムな位置から、動画の長さぶんをBGMにする。BGMで失敗したら、無音で作り直す(bgmUsed が false になる)。
 */
export async function buildTeaserVideo(
  pattern: ReelPattern,
  parts: Record<string, Buffer>,
  bgm?: Buffer | null
): Promise<{ video: Buffer; durationSec: number; bgmUsed: boolean }> {
  const binary = await usableFfmpeg();
  // 原因調べのために、動かす環境(見かけのコア数・メモリ・スレッド数)を残す
  console.log(`[instagram-reel] ffmpeg: ${binary} / パターン ${pattern.id} / コア数 ${cpus().length}, 空きメモリ ${Math.round(freemem() / 1048576)}MB, スレッド ${THREADS}`);
  const dir = await mkdtemp(join(tmpdir(), "reel-"));
  const startedAt = Date.now();
  try {
    // 部品のファイル名(名前.拡張子。teaserArgs と同じ)。パスは、決まった文字列で書く(動的に組み立てると、ビルドが、プロジェクト全体を同梱対象にしてしまう)
    const need = new Set(videoParts(pattern).map((p) => p.name));
    const missing = [...need].filter((name) => !parts[name]);
    if (missing.length > 0) throw new Error(`部品「${missing.join("・")}」がありません。`);
    const put = (name: string, path: string) => (need.has(name) ? writeFile(path, parts[name]) : undefined);
    await Promise.all([
      put("cover", join(dir, "cover.jpg")),
      put("paper", join(dir, "paper.jpg")),
      put("card", join(dir, "card.png")),
      put("note1", join(dir, "note1.png")),
      put("note", join(dir, "note.png")),
      put("label", join(dir, "label.png")),
      put("head", join(dir, "head.png")),
      put("main", join(dir, "main.png")),
      put("sub", join(dir, "sub.png")),
    ]);
    let bgmUsed = false;
    if (bgm) {
      try {
        await writeFile(join(dir, "bgm.audio"), bgm);
        const startSec = pickStartSec((await probeDuration(binary, dir)) ?? 0);
        await run(binary, teaserArgs(pattern, "reel.mp4", { startSec }), { cwd: dir, timeoutMs: BUILD_TIMEOUT_MS, label: "告知リールの組み立て(BGMあり)" });
        bgmUsed = true;
        console.log(`[instagram-reel] BGM: 曲の ${startSec}秒目から`);
      } catch (error) {
        console.error("[instagram-reel] BGMを入れられなかったため、無音で作り直します:", error);
      }
    }
    if (!bgmUsed) await run(binary, teaserArgs(pattern, "reel.mp4"), { cwd: dir, timeoutMs: BUILD_TIMEOUT_MS, label: "告知リールの組み立て" });
    console.log(`[instagram-reel] 組み立て: ${Date.now() - startedAt}ms`);
    return { video: await readFile(join(dir, "reel.mp4")), durationSec: REEL_SECONDS, bgmUsed };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
