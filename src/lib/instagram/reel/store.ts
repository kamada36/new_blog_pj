import "server-only";
import { prisma } from "@/lib/prisma";
import { objectExistsInR2, putObjectToR2 } from "@/lib/r2";
import { CAPTION_MAX_CHARS, countChars, normalizeCaption } from "../format";
import { pickNextSlots } from "../schedule";
import { parseScript } from "../script";
import { getInstagramSettings } from "../settings";
import { takenReelTimes, type ApproveResult } from "../store";
import { buildReelCaption } from "./format";
import { REEL_KIND_LABELS, type ReelKind } from "./kinds";
import { deleteKeys, loadReelTarget, sceneKey, stringList } from "./target";

// ストーリー・リールの作成(元の投稿から)・部品の画像づくり・承認・投稿予定の保存まわり。動画の組み立ては build.ts、投稿そのものは publish.ts。
// ストーリー(kind="story")もリール(kind="reel")も、同じ流れで作る(部品の一覧と、動画の組み立て方だけが違う)。
// 長い処理は、Netlifyの関数の時間制限(約60秒)を超えないよう、段階に分ける(カルーセルの画像づくりと同じ考え方):
//   ① 部品の画像を数枚ずつ(renderReelPages) → ② 記録して、動画の組み立てを始める(startVideoBuild) → ③ 動画の組み立て(バックグラウンド関数が build.ts を実行)

/**
 * 元の投稿から、ストーリー・リールを作る(1つの投稿に、種別ごとに1本まで)。動画は、このあと別の呼び出しで作る。
 * リールのキャプションは、元の投稿のキャプション(承認前に編集したもの)から始める。ストーリーには、キャプションを付けられない(下の文は、画面の確認用)。
 */
export async function createReel(postId: string, options: { kind: ReelKind; auto?: boolean }): Promise<{ id: string; sceneCount: number }> {
  const label = REEL_KIND_LABELS[options.kind];
  const post = await prisma.instagramPost.findUnique({
    where: { id: postId },
    select: { id: true, status: true, script: true, caption: true, article: { select: { title: true } }, reels: { where: { kind: options.kind }, select: { id: true } } },
  });
  if (!post) throw new Error("元の投稿が見つかりませんでした。");
  if (post.status !== "posted") throw new Error(`${label}は、フィードに投稿し終えた投稿から作ります。`);
  if (post.reels.length > 0) throw new Error(`この投稿は、すでに${label}を作成済みです。`);
  const caption = options.kind === "reel" ? post.caption : buildReelCaption(post.article.title, parseScript(post.script)?.hashtags ?? []);
  const created = await prisma.instagramReel.create({ data: { postId, kind: options.kind, caption, auto: options.auto === true }, select: { id: true } });
  const target = await loadReelTarget(created.id).catch(async (error) => {
    await prisma.instagramReel.delete({ where: { id: created.id } }).catch(() => undefined);
    throw error;
  });
  return { id: created.id, sceneCount: target.sceneCount };
}

/** 動画づくりをやり直せる状態か(投稿中は、動画を差し替えない) */
function assertEditable(status: string): void {
  if (status === "publishing") throw new Error("投稿中のリールは、動画を作り直せません。");
}

/**
 * 動画の部品(パターンの部品の順に、from から count 個。0始まり)を描いて、R2へ置く。画面が、数個ずつ、並行して呼び出す。
 * 表紙のスライド画像は、スライド画像を描く処理(render.tsx)で描き、文字・ステッカーなどは assets.tsx で描く(パターンごとに、部品が違う。patterns.ts)。
 */
export async function renderReelPages(reelId: string, from: number, count: number): Promise<void> {
  const target = await loadReelTarget(reelId);
  assertEditable(target.reel.status);
  if (!Number.isInteger(from) || !Number.isInteger(count) || from < 0 || count < 1 || from >= target.sceneCount) throw new Error("描く部品の指定が正しくありません。");
  const last = Math.min(from + count, target.sceneCount);
  const put = (index: number, body: Buffer, contentType: string) => putObjectToR2(sceneKey(reelId, target.hash, target.plan.parts[index]), body, contentType, "public, max-age=31536000, immutable");

  // リール: 台本を、1枚のページにまとめた部品(画像処理のライブラリは大きいので、実際に描くときだけ読み込む)
  if (target.plan.layout) {
    const { renderSummaryPart } = await import("./summaryAssets");
    await Promise.all(
      Array.from({ length: last - from }, async (_, n) => {
        const index = from + n;
        const { body, contentType } = await renderSummaryPart(target.script, target.options, target.plan.parts[index].name);
        await put(index, body, contentType);
      })
    );
    return;
  }

  // ストーリー: 表紙+文字・ステッカーなど
  const look = target.plan.look!;
  const [{ renderSlides }, { renderPart }] = await Promise.all([import("../render"), import("./assets")]);
  // 表紙のスライド画像は、使う部品が複数あっても、この呼び出しの中で1回だけ描く
  let slidePromise: Promise<Buffer> | undefined;
  const slide = () => (slidePromise ??= renderSlides(target.script, { ...target.options, onlyCover: true }, { from: 0, count: 1 }).then((slides) => slides[0]));
  await Promise.all(
    Array.from({ length: last - from }, async (_, n) => {
      const index = from + n;
      const { body, contentType } = await renderPart(look, look.pattern.parts[index].name, slide);
      await put(index, body, contentType);
    })
  );
}

/**
 * 部品の画像がすべて揃っているのを確かめて記録し、動画の組み立てを「作成中」にする(組み立て自体は、バックグラウンド関数が行う)。
 * 動画を作り直すので、投稿前のリールは、承認待ちに戻す(承認済みでも、新しい動画を見てから承認し直す)。
 */
export async function startVideoBuild(reelId: string): Promise<void> {
  const target = await loadReelTarget(reelId);
  assertEditable(target.reel.status);
  if (target.reel.videoStatus === "building") return;
  const keys = target.plan.parts.map((part) => sceneKey(reelId, target.hash, part));
  const found = await Promise.all(keys.map((k) => objectExistsInR2(k).catch(() => false)));
  const missing = found.flatMap((ok, i) => (ok ? [] : [i + 1]));
  if (missing.length > 0) throw new Error(`部品の画像の一部(${missing.join("・")}個目)が作られていません。「動画を作る」を、もう一度押してください。`);

  const resetPost = target.reel.status === "posted" ? {} : { status: "draft", scheduledAt: null, creationId: null, attempts: 0, errorMessage: null };
  await prisma.instagramReel.update({
    where: { id: reelId },
    data: { sceneKeys: keys, sceneHash: target.hash, videoStatus: "building", videoStartedAt: new Date(), videoError: null, ...resetPost },
  });
  // 古い部品の画像は、(残っていれば)消す
  await deleteKeys(target.reel.sceneKeys.filter((k) => !keys.includes(k)));
}

/** 動画の作成を、失敗として記録する(バックグラウンド関数を起動できなかったときなど) */
export async function failVideoBuild(reelId: string, message: string): Promise<void> {
  await prisma.instagramReel.updateMany({ where: { id: reelId, videoStatus: "building" }, data: { videoStatus: "error", videoError: message.slice(0, 500) } });
}

/** リールのキャプションを保存する(承認済みなら、承認待ちに戻す。内容が変わるため) */
export async function saveReelCaption(reelId: string, captionInput: string): Promise<void> {
  const caption = normalizeCaption(captionInput);
  if (!caption) throw new Error("キャプションを入力してください。");
  if (countChars(caption) > CAPTION_MAX_CHARS) throw new Error(`キャプションは${CAPTION_MAX_CHARS}文字以内にしてください(いま${countChars(caption)}文字)。`);
  const reel = await prisma.instagramReel.findUnique({ where: { id: reelId }, select: { status: true } });
  if (!reel) throw new Error("リールが見つかりませんでした。");
  if (reel.status === "posted" || reel.status === "publishing") throw new Error("投稿済み・投稿中のリールは編集できません。");
  await prisma.instagramReel.update({ where: { id: reelId }, data: { caption, status: "draft", scheduledAt: null, creationId: null, errorMessage: null, attempts: 0 } });
}

// ─── 承認・投稿予定 ─────────────────────────────────────────────────────

/** 承認する。連携済みで、動画が最新の(できあがっている)リールだけが対象。投稿日時は、設定の曜日・時間帯から、空いている日を順に自動で割り当てる。 */
export async function approveReels(ids: string[]): Promise<ApproveResult> {
  const settings = await getInstagramSettings();
  if (!settings.connected) {
    return { approved: 0, rejected: ids.map((id) => ({ id, reason: "Instagramが未連携です。Instagramの投稿ページ上部の「Instagram連携」でアクセストークンを登録してください。" })) };
  }

  const reels = await prisma.instagramReel.findMany({
    where: { id: { in: ids } },
    orderBy: { createdAt: "asc" },
    select: { id: true, kind: true, status: true, caption: true, videoStatus: true, videoHash: true, videoUrl: true },
  });
  const rejected: ApproveResult["rejected"] = [];
  const ok: { id: string; kind: string }[] = [];
  for (const reel of reels) {
    if (reel.status !== "draft" && reel.status !== "skipped") {
      rejected.push({ id: reel.id, reason: "承認待ち・スキップのリールだけ、承認できます。" });
      continue;
    }
    if (reel.videoStatus !== "ready" || !reel.videoUrl) {
      rejected.push({ id: reel.id, reason: "動画ができていません。「動画を作る」を実行してください。" });
      continue;
    }
    const target = await loadReelTarget(reel.id).catch(() => null);
    if (!target || reel.videoHash !== target.hash) rejected.push({ id: reel.id, reason: "動画が最新ではありません(元の台本や設定が変わりました)。「動画を作り直す」を実行してください。" });
    else if (reel.kind === "reel" && countChars(reel.caption) > CAPTION_MAX_CHARS) rejected.push({ id: reel.id, reason: `キャプションが${CAPTION_MAX_CHARS}文字を超えています。` });
    else ok.push({ id: reel.id, kind: reel.kind });
  }
  if (ok.length === 0) return { approved: 0, rejected };

  // 投稿の日は、種別ごとに、設定の曜日・時間帯のうち、空いている日を順に割り当てる(ストーリーとリールは、別の枠)
  const updates: { id: string; at: Date }[] = [];
  for (const kind of [...new Set(ok.map((r) => r.kind))]) {
    const ids = ok.filter((r) => r.kind === kind).map((r) => r.id);
    const taken = await takenReelTimes(ids, kind);
    const slots = pickNextSlots({ weekdays: settings.weekdays, frame: settings.frame, taken, now: new Date() }, ids.length);
    for (const id of ids.slice(slots.length)) rejected.push({ id, reason: "投稿できる日が見つかりませんでした(設定の曜日・時間帯を確認してください)。" });
    updates.push(...ids.slice(0, slots.length).map((id, i) => ({ id, at: slots[i] })));
  }
  await prisma.$transaction(
    updates.map(({ id, at }) => prisma.instagramReel.update({ where: { id }, data: { status: "approved", scheduledAt: at, errorMessage: null, attempts: 0 } })),
    { timeout: 20_000 }
  );
  return { approved: updates.length, rejected };
}

/** 承認を取り消して、承認待ちに戻す(投稿予定も外す)。 */
export async function unapproveReel(id: string): Promise<boolean> {
  const res = await prisma.instagramReel.updateMany({ where: { id, status: "approved" }, data: { status: "draft", scheduledAt: null } });
  return res.count > 0;
}

export async function skipReel(id: string): Promise<void> {
  await prisma.instagramReel.updateMany({ where: { id, status: { in: ["draft", "approved", "error"] } }, data: { status: "skipped", scheduledAt: null } });
}

/** 投稿予定の日時を変える(承認済みのリールだけ)。 */
export async function rescheduleReel(id: string, scheduledAt: Date): Promise<boolean> {
  const res = await prisma.instagramReel.updateMany({ where: { id, status: "approved" }, data: { scheduledAt } });
  return res.count > 0;
}

/** エラーのリールを、もう一度投稿できる状態(承認済み・すぐ投稿)にする。コンテナも作り直す(動画の処理に失敗したコンテナは、再利用できないため)。 */
export async function retryReel(id: string): Promise<boolean> {
  const res = await prisma.instagramReel.updateMany({
    where: { id, status: "error" },
    data: { status: "approved", scheduledAt: new Date(), attempts: 0, errorMessage: null, creationId: null },
  });
  return res.count > 0;
}

/** 投稿済みのリールを、下書きに戻す(Instagram側で削除したあとに、もう一度使うため)。投稿の記録は消し、動画はそのまま残す。 */
export async function revertReelToDraft(id: string): Promise<boolean> {
  const res = await prisma.instagramReel.updateMany({
    where: { id, status: "posted" },
    data: { status: "draft", scheduledAt: null, creationId: null, mediaId: null, permalink: null, postedAt: null, attempts: 0, errorMessage: null },
  });
  return res.count > 0;
}

/** リール(動画・部品の画像も)を削除する。投稿済み・投稿中のものは、履歴として残すため削除できない。元の投稿は残る。 */
export async function deleteReel(id: string): Promise<boolean> {
  const reel = await prisma.instagramReel.findUnique({ where: { id }, select: { status: true, sceneKeys: true, videoKey: true } });
  if (!reel || reel.status === "posted" || reel.status === "publishing") return false;
  await prisma.instagramReel.delete({ where: { id } });
  await deleteKeys([...stringList(reel.sceneKeys), reel.videoKey]);
  return true;
}

/** 「作成中」のまま止まっている動画(バックグラウンド関数が途中で終わったなど)を、失敗として記録する。一覧を開いたときに呼ぶ。 */
export async function expireStaleBuilds(staleMs: number): Promise<void> {
  await prisma.instagramReel.updateMany({
    where: { videoStatus: "building", videoStartedAt: { lt: new Date(Date.now() - staleMs) } },
    data: { videoStatus: "error", videoError: "動画の作成が途中で止まりました。「動画を作り直す」を押してください。" },
  });
}
