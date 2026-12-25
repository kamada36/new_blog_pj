import "server-only";
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { cpus, freemem, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pickStartSec } from "./bgm";
import { REEL_HEIGHT, REEL_WIDTH } from "./format";
import type { PatternId, ReelPartSpec, ReelPattern } from "./patterns";
import { SUMMARY_WIDTH, SUMMARY_X, TITLE_HEIGHT, TITLE_START_SEC, TITLE_TOP, type SummaryLayout } from "./summary";
import { REEL_SECONDS } from "./timeline";

// 部品の画像から、動画(MP4)を、ffmpegで組み立てる。
//   ストーリー(告知動画): 表紙・文字・ステッカーなど(パターンごとに違う) → teaserFilter / buildTeaserVideo
//   リール(投稿の内容を1枚にまとめた動画): 背景・見出し・各項目・最後の一言 → summaryFilter / buildSummaryVideo
// ffmpeg は npm の ffmpeg-static が持つ実行ファイルを使う(Netlifyでは、バックグラウンド関数に同梱する。netlify.toml の included_files)。
// この関数の中で `import "ffmpeg-static"` はしない: 関数は esbuild で1つのファイルにまとめるため、実行ファイルの場所を、まとめたファイルの位置から探してしまう。
// 代わりに、実行時に、決まった場所から探す(findFfmpeg)。
//
// 動画は、表紙をゆっくりズームさせ、その上に、文字・ステッカーなどを、動きをつけて重ねたもの(約6秒、180フレーム)。
// 以前の、複数のシーンをつなぐ方式(1000フレーム超)より、処理が軽い。

const FPS = 30;
/** 組み立ての時間の上限(バックグラウンド関数は最大15分)。手元では、CPU1コアでも数秒〜10秒ほどで終わるので、これを超えるのは異常 */
const BUILD_TIMEOUT_MS = 4 * 60 * 1000;
/** BGMを載せる段(映像は写すだけなので、短い)の時間切れ */
const BGM_TIMEOUT_MS = 90 * 1000;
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
 * 入力の音声は、曲の途中から、動画の長さぶんだけ切り出したもの(reelArgs の -ss / -t)。
 */
export function bgmFilter(index: number, durationSec: number = REEL_SECONDS): string {
  return `[${index}:a]aformat=channel_layouts=stereo,loudnorm=I=-14:TP=-1.5:LRA=11,afade=t=in:st=0:d=0.2,afade=t=out:st=${round(durationSec - 0.9)}:d=0.9,apad[aout]`;
}

const round = (n: number) => Math.round(n * 100) / 100;

// ─── リール(投稿の内容を1枚にまとめた動画)の動き ──────────────────────────
// 背景の上に、見出しのブロックが弾んで現れ、本編の項目が、1つずつ、右から滑り込んで現れ、最後に、キャラクターの一言が、下から上がってくる。
// 位置は、すべて、部品の画像の左上(px)。部品の大きさは、summary.ts の配置と、同じ寸法で描いてある。

/** 時刻 s から d 秒かけて、1 → 0 に近づく進み具合(滑り込みの距離に掛ける)。2乗で、終わりぎわをゆっくりにする */
const slideLeft = (s: number, d: number) => `pow(clip(1-(t-${s})/${d},0,1),2)`;

/** ffmpeg のフィルタ。入力は、layout.videoPartNames の順(0=背景 1=見出し 2〜=各項目 最後=最後の一言) */
export function summaryFilter(layout: SummaryLayout): string {
  const lines: string[] = [];
  lines.push("[0:v]format=yuv420p[bg]");
  const titleCx = SUMMARY_X + SUMMARY_WIDTH / 2;
  const titleCy = TITLE_TOP + TITLE_HEIGHT / 2;
  lines.push(`[1:v]format=rgba,${scaleBy(pop(TITLE_START_SEC, 1.06))}[t]`);
  lines.push(`[bg][t]overlay=x='${titleCx}-w/2':y='${titleCy}-h/2':eval=frame[v0]`);
  let last = "v0";
  layout.items.forEach((item, i) => {
    const input = 2 + i;
    const next = `v${i + 1}`;
    lines.push(`[${input}:v]format=rgba,${fadeIn(item.startSec, 0.3)}[i${i}]`);
    lines.push(`[${last}][i${i}]overlay=x='${item.x}+150*${slideLeft(item.startSec, 0.4)}':y='${item.y}':eval=frame[${next}]`);
    last = next;
  });
  const outroInput = 2 + layout.items.length;
  const { outro } = layout;
  lines.push(`[${outroInput}:v]format=rgba,${fadeIn(outro.startSec, 0.3)}[o]`);
  lines.push(`[${last}][o]overlay=x='${outro.x}':y='${outro.y}+60*${slideLeft(outro.startSec, 0.4)}':eval=frame,format=yuv420p[vout]`);
  return lines.join(";");
}

// ─── 組み立て ───────────────────────────────────────────────────────────

interface VideoSpec {
  /** 部品の画像のファイル名(同じフォルダの「名前.拡張子」)。ffmpegの入力の順 */
  files: string[];
  /** 映像のフィルタ(最後の出力は [vout]) */
  filter: string;
  durationSec: number;
}

/**
 * 映像を作る ffmpeg の引数。音声は、無音のAAC(Instagramが音声のない動画を弾くことがないよう、念のため付ける)。
 * BGMは、ここでは入れない。映像のフィルタ(部品の画像を何枚も重ねる)とBGMの処理を同じ ffmpeg に同居させると、メモリの上限(Netlifyの関数は1GB)に届いて落ちることがあるため、
 * 映像を作り終えてから、別の ffmpeg で音を載せる(muxArgs)。
 */
function reelArgs(spec: VideoSpec, output: string): string[] {
  const seconds = String(spec.durationSec);
  const loop = (file: string) => ["-loop", "1", "-framerate", String(FPS), "-t", seconds, "-i", file];
  const audioInput = ["-f", "lavfi", "-t", seconds, "-i", "anullsrc=channel_layout=stereo:sample_rate=44100"];
  return [
    // -stats: 進み具合(frame=…)を標準エラーに出す。時間切れ・失敗のときの原因調べに使う
    "-y", "-hide_banner", "-loglevel", "error", "-stats",
    "-filter_threads", String(THREADS), "-filter_complex_threads", "1",
    ...spec.files.flatMap(loop),
    ...audioInput,
    "-filter_complex", spec.filter, "-map", "[vout]", "-map", `${spec.files.length}:a`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-threads", String(THREADS), "-profile:v", "high", "-pix_fmt", "yuv420p", "-r", String(FPS),
    "-c:a", "aac", "-b:a", "96k", "-ar", "44100", "-shortest", "-t", seconds, "-movflags", "+faststart",
    output,
  ];
}

const fileOf = (p: ReelPartSpec) => `${p.name}.${p.ext}`;

function teaserSpec(pattern: ReelPattern): VideoSpec {
  return { files: videoParts(pattern).map(fileOf), filter: teaserFilter(pattern.id), durationSec: REEL_SECONDS };
}

function summarySpec(layout: SummaryLayout): VideoSpec {
  const ext = new Map(layout.parts.map((p) => [p.name, p.ext]));
  return { files: layout.videoPartNames.map((name) => `${name}.${ext.get(name)}`), filter: summaryFilter(layout), durationSec: layout.durationSec };
}

/** 映像を作ったあと、その音声(無音)を、BGM(曲の startSec 秒目から、動画の長さぶん)に差し替える ffmpeg の引数。映像は作り直さずに、そのまま写す(メモリも時間も、ほとんど使わない) */
export function muxArgs(input: string, output: string, startSec: number, durationSec: number): string[] {
  const seconds = String(durationSec);
  return [
    "-y", "-hide_banner", "-loglevel", "error",
    "-i", input,
    "-ss", String(startSec), "-t", seconds, "-i", BGM_FILE,
    "-filter_complex", bgmFilter(1, durationSec),
    "-map", "0:v", "-map", "[aout]",
    "-c:v", "copy", "-c:a", "aac", "-b:a", "96k", "-ar", "44100", "-shortest", "-t", seconds, "-movflags", "+faststart",
    output,
  ];
}

/** ストーリーの動画(映像だけ。無音のAAC付き)を作る ffmpeg の引数(部品の画像は、同じフォルダの「名前.拡張子」) */
export function teaserArgs(pattern: ReelPattern, output: string): string[] {
  return reelArgs(teaserSpec(pattern), output);
}

/** リールの動画(映像だけ。無音のAAC付き)を作る ffmpeg の引数 */
export function summaryArgs(layout: SummaryLayout, output: string): string[] {
  return reelArgs(summarySpec(layout), output);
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
 * 部品の画像をフォルダへ書き出して、ffmpegで動画にする。parts は、部品の名前 → 画像。
 * 先に映像(無音)を作り、bgm(音源の中身)があれば、曲のランダムな位置から動画の長さぶんをBGMにして載せる。BGMの段で失敗したら、無音の動画をそのまま使う(bgmUsed が false になる。映像は作り直さない)。
 */
async function buildVideo(kind: string, spec: VideoSpec, need: string[], parts: Record<string, Buffer>, bgm?: Buffer | null): Promise<{ video: Buffer; durationSec: number; bgmUsed: boolean }> {
  const binary = await usableFfmpeg();
  // 原因調べのために、動かす環境(見かけのコア数・メモリ・スレッド数)を残す
  console.log(`[instagram-reel] ffmpeg: ${binary} / ${kind} / コア数 ${cpus().length}, 空きメモリ ${Math.round(freemem() / 1048576)}MB, スレッド ${THREADS}`);
  const dir = await mkdtemp(join(tmpdir(), "reel-"));
  const startedAt = Date.now();
  try {
    // 部品のファイル名(名前.拡張子。reelArgs と同じ)。パスは、決まった文字列で書く(動的に組み立てると、ビルドが、プロジェクト全体を同梱対象にしてしまう)
    const needed = new Set(need);
    const missing = [...needed].filter((name) => !parts[name]);
    if (missing.length > 0) throw new Error(`部品「${missing.join("・")}」がありません。`);
    const put = (name: string, path: string) => (needed.has(name) ? writeFile(path, parts[name]) : undefined);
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
      put("bg", join(dir, "bg.jpg")),
      put("title", join(dir, "title.png")),
      put("item1", join(dir, "item1.png")),
      put("item2", join(dir, "item2.png")),
      put("item3", join(dir, "item3.png")),
      put("item4", join(dir, "item4.png")),
      put("item5", join(dir, "item5.png")),
      put("item6", join(dir, "item6.png")),
      put("item7", join(dir, "item7.png")),
      put("outro", join(dir, "outro.png")),
    ]);
    await run(binary, reelArgs(spec, "reel.mp4"), { cwd: dir, timeoutMs: BUILD_TIMEOUT_MS, label: `${kind}の組み立て` });
    console.log(`[instagram-reel] 映像の組み立て: ${Date.now() - startedAt}ms`);
    let output = "reel.mp4";
    let bgmUsed = false;
    if (bgm) {
      try {
        await writeFile(join(dir, "bgm.audio"), bgm);
        const startSec = pickStartSec((await probeDuration(binary, dir)) ?? 0, undefined, spec.durationSec);
        await run(binary, muxArgs("reel.mp4", "final.mp4", startSec, spec.durationSec), { cwd: dir, timeoutMs: BGM_TIMEOUT_MS, label: `${kind}にBGMを載せる` });
        output = "final.mp4";
        bgmUsed = true;
        console.log(`[instagram-reel] BGM: 曲の ${startSec}秒目から(${Date.now() - startedAt}ms)`);
      } catch (error) {
        console.error("[instagram-reel] BGMを載せられなかったため、無音の動画のままにします:", error);
      }
    }
    return { video: await readFile(join(dir, output)), durationSec: spec.durationSec, bgmUsed };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** ストーリー(告知動画)のMP4を、部品の画像から組み立てる。長さ(秒)も返す。 */
export async function buildTeaserVideo(pattern: ReelPattern, parts: Record<string, Buffer>, bgm?: Buffer | null): Promise<{ video: Buffer; durationSec: number; bgmUsed: boolean }> {
  return buildVideo(`ストーリー(パターン ${pattern.id})`, teaserSpec(pattern), videoParts(pattern).map((p) => p.name), parts, bgm);
}

/** リール(投稿の内容を1枚にまとめた動画)のMP4を、部品の画像から組み立てる。 */
export async function buildSummaryVideo(layout: SummaryLayout, parts: Record<string, Buffer>, bgm?: Buffer | null): Promise<{ video: Buffer; durationSec: number; bgmUsed: boolean }> {
  return buildVideo("リール", summarySpec(layout), layout.videoPartNames, parts, bgm);
}
