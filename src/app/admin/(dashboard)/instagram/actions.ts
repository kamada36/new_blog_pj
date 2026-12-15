"use server";

import { z } from "zod";
import { getSessionUser } from "@/lib/auth";
import { describeAiError } from "@/lib/ai/provider";
import { InstagramApiError } from "@/lib/instagram/api";
import { AiTimeoutError } from "@/lib/instagram/generate";
import { isTimeKey, parseTimeFrame } from "@/lib/instagram/format";
import { CAPTION_GUIDE_MAX, COVER_FONTS, CTA_TEXT_LIMITS, handleFromLink } from "@/lib/instagram/options";
import { getModel } from "@/lib/ai/models";
import { publishPost } from "@/lib/instagram/publish";
import { fromJstInputValue } from "@/lib/instagram/schedule";
import { parseScript, slideCount } from "@/lib/instagram/script";
import { listDraftsNeedingImages, saveInstagramWeeklySettings, validateInstagramWeeklySettings } from "@/lib/instagram/weekly";
import { connectInstagram, disconnectInstagram, saveContentSettings, saveInstagramSchedule } from "@/lib/instagram/settings";
import {
  approvePosts,
  createDraftScript,
  deletePost,
  pickCandidates,
  regenerateScript,
  renderFinish,
  renderPostPages,
  reschedule,
  retry,
  revertToDraft,
  saveEdit,
  skipPost,
  unapprove,
  type ApproveResult,
  type InstagramCandidate,
} from "@/lib/instagram/store";
import { prisma } from "@/lib/prisma";

/** retryable: もう一度押せば通ることが多い失敗(AIの応答の時間切れ)。画面側が、自動でもう1回やり直す。 */
type ActionResult<T = object> = ({ ok: true } & T) | { ok: false; error: string; retryable?: boolean };

const SESSION_EXPIRED = "セッションが切れました。ログインし直してください。";
/** 「今すぐ投稿」で、Instagramの処理を待つ時間の目安。Netlifyの関数は60秒で打ち切られる。 */
const PUBLISH_NOW_BUDGET_MS = 45_000;

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof InstagramApiError) return error.message;
  const aiMessage = describeAiError(error);
  return aiMessage || (error instanceof Error ? error.message : fallback);
}

// ─── 連携・設定 ─────────────────────────────────────────────────────────

/** 貼り付けられたアクセストークンでアカウントを確認し、連携を保存する。 */
export async function connectInstagramAction(token: string): Promise<ActionResult<{ username: string }>> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  try {
    return { ok: true, ...(await connectInstagram(String(token ?? ""))) };
  } catch (error) {
    console.error("[instagram] 連携に失敗しました:", error);
    return { ok: false, error: error instanceof Error ? error.message : "連携に失敗しました。" };
  }
}

export async function disconnectInstagramAction(): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  await disconnectInstagram();
  return { ok: true };
}

const scheduleSettingsSchema = z.object({
  weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  start: z.string(),
  end: z.string(),
});

/** 投稿する曜日と時間帯を保存する。すでに割り当てた予定は変わらない。 */
export async function saveInstagramScheduleAction(input: z.input<typeof scheduleSettingsSchema>): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const parsed = scheduleSettingsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "曜日を1つ以上選んでください。" };
  if (!isTimeKey(parsed.data.start) || !isTimeKey(parsed.data.end)) return { ok: false, error: "時刻は HH:mm の形で入力してください。" };
  const frame = parseTimeFrame(`${parsed.data.start}-${parsed.data.end}`);
  if (!frame) return { ok: false, error: "開始時刻は、終了時刻より前にしてください。" };
  await saveInstagramSchedule([...new Set(parsed.data.weekdays)], frame);
  return { ok: true };
}

const contentSettingsSchema = z.object({
  aiModel: z.string().max(100),
  xHandle: z.string().max(300),
  threadsHandle: z.string().max(300),
  showSocials: z.boolean(),
  coverFont: z.string().max(50),
  ctaHeadline: z.string().max(CTA_TEXT_LIMITS.headline),
  ctaPill: z.string().max(CTA_TEXT_LIMITS.pill),
  ctaHost: z.string().max(CTA_TEXT_LIMITS.host),
  recapTitle: z.string().max(CTA_TEXT_LIMITS.recapTitle),
  recapNote: z.string().max(CTA_TEXT_LIMITS.recapNote),
  footerText: z.string().max(CTA_TEXT_LIMITS.footer),
  captionGuide: z.string().max(CAPTION_GUIDE_MAX),
});

/**
 * スライド・キャプションの設定(AIモデル・SNSのアカウント名・最後のスライドの固定文言・キャプションの案内文・表紙のフォント)を保存する。
 * 空欄は「標準を使う」。保存済みの投稿は、画像の見た目が変わる設定なら、「画像が最新ではありません」と表示され、作り直しの対象になる。
 */
export async function saveInstagramContentSettingsAction(input: z.input<typeof contentSettingsSchema>): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const parsed = contentSettingsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "文字数が多すぎる項目があります。各欄の文字数の上限を確認してください。" };
  const v = parsed.data;
  if (v.aiModel && !getModel(v.aiModel)) return { ok: false, error: "選んだAIモデルが一覧にありません。" };
  if (v.coverFont && !COVER_FONTS.some((f) => f.id === v.coverFont)) return { ok: false, error: "選んだフォントが一覧にありません。" };
  if (v.xHandle.trim() && !handleFromLink(v.xHandle)) return { ok: false, error: "Xのアカウント名は、「@名前」または「https://x.com/名前」の形で入力してください。" };
  if (v.threadsHandle.trim() && !handleFromLink(v.threadsHandle)) return { ok: false, error: "Threadsのアカウント名は、「@名前」または「https://www.threads.net/@名前」の形で入力してください。" };
  await saveContentSettings(v);
  return { ok: true };
}

// ─── 作成 ───────────────────────────────────────────────────────────────

/** 次に作る記事と切り口を選ぶ(画面側が、1件ずつ createInstagramDraftAction を呼ぶ)。 */
export async function pickInstagramCandidatesAction(input: { count: number; excludeArticleIds: string[] }): Promise<ActionResult<{ candidates: InstagramCandidate[] }>> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const count = Math.min(10, Math.max(1, Math.floor(Number(input.count) || 1)));
  return { ok: true, candidates: await pickCandidates(count, (input.excludeArticleIds ?? []).slice(0, 500)) };
}

/**
 * 1件の台本をAIで作って保存する(画像は、このあと renderInstagramPagesAction で描く)。
 * Netlifyの関数は約60秒で打ち切られるため、AIの処理と、画像の処理は、別々の呼び出しにしている。
 */
export async function createInstagramScriptAction(input: { articleId: string; variant: number; modelId?: string }): Promise<ActionResult<{ id: string; pageCount: number }>> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const startedAt = Date.now();
  try {
    const created = await createDraftScript(String(input.articleId), Number(input.variant), input.modelId ? String(input.modelId) : undefined);
    console.log(`[instagram] 台本を作成しました(${Date.now() - startedAt}ms, モデル: ${input.modelId || "標準"})`);
    return { ok: true, ...created };
  } catch (error) {
    console.error("[instagram] 台本の作成に失敗しました:", error);
    if (error instanceof AiTimeoutError) return { ok: false, error: error.message, retryable: true };
    return { ok: false, error: errorMessage(error, "台本の作成に失敗しました。") };
  }
}

/** 同じ記事・切り口で、台本をAIで作り直す(承認前の投稿だけ)。画像は、このあと描き直す。 */
export async function regenerateInstagramScriptAction(id: string, modelId?: string): Promise<ActionResult<{ pageCount: number }>> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  try {
    return { ok: true, ...(await regenerateScript(String(id), modelId ? String(modelId) : undefined)) };
  } catch (error) {
    console.error("[instagram] 台本の作り直しに失敗しました:", error);
    if (error instanceof AiTimeoutError) return { ok: false, error: error.message, retryable: true };
    return { ok: false, error: errorMessage(error, "台本の作り直しに失敗しました。") };
  }
}

const pagesSchema = z.object({ id: z.string().min(1).max(100), from: z.number().int().min(0).max(20), count: z.number().int().min(1).max(10) });

/** 画像の一部(from から count 枚。0始まり)を描いて保存する。画面が、数枚ずつ、並行して呼び出す。 */
export async function renderInstagramPagesAction(input: z.input<typeof pagesSchema>): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const parsed = pagesSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "描くページの指定が正しくありません。" };
  const startedAt = Date.now();
  try {
    await renderPostPages(parsed.data.id, parsed.data.from, parsed.data.count);
    console.log(`[instagram] 画像を描きました(${parsed.data.from}〜+${parsed.data.count}枚, ${Date.now() - startedAt}ms)`);
    return { ok: true };
  } catch (error) {
    console.error("[instagram] 画像の描画に失敗しました:", error);
    return { ok: false, error: errorMessage(error, "画像を作れませんでした。") };
  }
}

/** 描いた画像がすべて揃っているのを確かめて、投稿に記録する(これで「画像が最新」になる)。 */
export async function finishInstagramRenderAction(id: string): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  try {
    await renderFinish(String(id));
    return { ok: true };
  } catch (error) {
    console.error("[instagram] 画像の仕上げに失敗しました:", error);
    return { ok: false, error: errorMessage(error, "画像を仕上げられませんでした。") };
  }
}

/** 台本・キャプションの編集を保存する(承認済みなら承認待ちに戻る)。画像は、このあと描き直す。 */
export async function saveInstagramEditAction(input: { id: string; script: unknown; caption: string }): Promise<ActionResult<{ pageCount: number }>> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  try {
    return { ok: true, ...(await saveEdit(String(input.id), input.script, String(input.caption ?? ""))) };
  } catch (error) {
    console.error("[instagram] 編集の保存に失敗しました:", error);
    return { ok: false, error: errorMessage(error, "保存に失敗しました。") };
  }
}

// ─── 承認・投稿 ─────────────────────────────────────────────────────────

const idsSchema = z.array(z.string().min(1).max(100)).min(1).max(100);

/** 承認する。投稿日時は、設定の曜日・時間帯から自動で決まる。時間になると、サイトが自動で投稿する。 */
export async function approveInstagramAction(ids: string[]): Promise<ActionResult<ApproveResult>> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const parsed = idsSchema.safeParse(ids);
  if (!parsed.success) return { ok: false, error: "対象が選ばれていません。" };
  try {
    return { ok: true, ...(await approvePosts(parsed.data)) };
  } catch (error) {
    console.error("[instagram] 承認に失敗しました:", error);
    return { ok: false, error: errorMessage(error, "承認に失敗しました。") };
  }
}

export async function unapproveInstagramAction(id: string): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  return (await unapprove(String(id))) ? { ok: true } : { ok: false, error: "承認済みの投稿だけ、取り消せます(投稿が始まっていないか確認してください)。" };
}

export async function skipInstagramAction(id: string): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  await skipPost(String(id));
  return { ok: true };
}

export async function deleteInstagramAction(id: string): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  return (await deletePost(String(id))) ? { ok: true } : { ok: false, error: "投稿済み・投稿中の投稿は削除できません。" };
}

/** 投稿予定の日時を変える。値は日本時間の "yyyy-MM-ddTHH:mm"。 */
export async function rescheduleInstagramAction(input: { id: string; scheduledAt: string }): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const date = fromJstInputValue(String(input.scheduledAt ?? ""));
  if (!date) return { ok: false, error: "日時の形式が正しくありません。" };
  return (await reschedule(String(input.id), date)) ? { ok: true } : { ok: false, error: "承認済みの投稿だけ、日時を変えられます。" };
}

/** エラーになった投稿を、もう一度投稿する(すぐに、次の自動実行で投稿される)。 */
export async function retryInstagramAction(id: string): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  return (await retry(String(id))) ? { ok: true } : { ok: false, error: "エラーの投稿だけ、再試行できます。" };
}

/** 投稿済みの投稿を下書きに戻す(Instagram側で削除したあとに、もう一度使うため)。 */
export async function revertInstagramToDraftAction(id: string): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  return (await revertToDraft(String(id))) ? { ok: true } : { ok: false, error: "投稿済みの投稿だけ、下書きに戻せます。" };
}

/** 承認済み(未承認なら承認して)の投稿を、予定を待たずに、いますぐ投稿する。 */
export async function publishInstagramNowAction(id: string): Promise<ActionResult<{ permalink: string | null; pending: boolean }>> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const postId = String(id);
  try {
    const post = await prisma.instagramPost.findUnique({ where: { id: postId }, select: { status: true } });
    if (!post) return { ok: false, error: "投稿が見つかりませんでした。" };
    if (post.status === "draft" || post.status === "skipped") {
      const approved = await approvePosts([postId]);
      if (approved.approved === 0) return { ok: false, error: approved.rejected[0]?.reason ?? "承認できませんでした。" };
    } else if (post.status === "error") {
      await retry(postId);
    }
    // 予定の日時を「いま」にして、投稿する
    await prisma.instagramPost.updateMany({ where: { id: postId, status: "approved" }, data: { scheduledAt: new Date() } });
    const outcome = await publishPost(postId, PUBLISH_NOW_BUDGET_MS);
    if (outcome.kind === "posted") return { ok: true, permalink: outcome.permalink, pending: false };
    if (outcome.kind === "pending") return { ok: true, permalink: null, pending: true };
    if (outcome.kind === "retry" || outcome.kind === "error") return { ok: false, error: outcome.message };
    return { ok: false, error: "この投稿は、いま投稿できる状態ではありません。" };
  } catch (error) {
    console.error("[instagram] 今すぐ投稿に失敗しました:", error);
    return { ok: false, error: errorMessage(error, "投稿に失敗しました。") };
  }
}

// ─── 毎週の自動作成 ─────────────────────────────────────────────────────

const weeklySchema = z.object({ enabled: z.boolean(), count: z.number(), weeksAhead: z.number() });

/** 毎週日曜の「投稿案の自動作成」の設定を保存する(オン・オフ、1週間の本数、何週先か)。 */
export async function saveInstagramWeeklyAction(input: z.input<typeof weeklySchema>): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const parsed = weeklySchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "入力内容が正しくありません。" };
  const invalid = validateInstagramWeeklySettings(parsed.data);
  if (invalid) return { ok: false, error: invalid };
  await saveInstagramWeeklySettings(parsed.data);
  return { ok: true };
}

/** 画像がまだ無い承認待ちの案(と、そのスライド枚数)を返す。画面が、1件ずつ画像を描く(renderAllPages)。 */
export async function listInstagramImageJobsAction(): Promise<ActionResult<{ jobs: { id: string; pageCount: number }[] }>> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const ids = await listDraftsNeedingImages();
  const rows = await prisma.instagramPost.findMany({ where: { id: { in: ids } }, orderBy: { scheduledAt: "asc" }, select: { id: true, script: true } });
  const jobs = rows.flatMap((r) => {
    const script = parseScript(r.script);
    return script ? [{ id: r.id, pageCount: slideCount(script) }] : [];
  });
  return { ok: true, jobs };
}
