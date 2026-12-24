"use server";

import { after } from "next/server";
import { headers } from "next/headers";
import { z } from "zod";
import { getSessionUser } from "@/lib/auth";
import { InstagramApiError } from "@/lib/instagram/api";
import { fromJstInputValue } from "@/lib/instagram/schedule";
import { approveReels, createReel, deleteReel, failVideoBuild, renderReelPages, rescheduleReel, retryReel, revertReelToDraft, saveReelCaption, skipReel, startVideoBuild, unapproveReel } from "@/lib/instagram/reel/store";
import { executeVideoBuild } from "@/lib/instagram/reel/build";
import { isNetlifyMode, triggerReelBackground } from "@/lib/instagram/reel/dispatch";
import { REEL_KINDS } from "@/lib/instagram/reel/kinds";
import { publishReel } from "@/lib/instagram/reel/publish";
import { saveReelAutoSettings } from "@/lib/instagram/settings";
import { REEL_DELAY_HOURS_MAX, REEL_DELAY_HOURS_MIN } from "@/lib/instagram/reel/autoSchedule";
import type { ApproveResult } from "@/lib/instagram/store";
import { prisma } from "@/lib/prisma";

type ActionResult<T = object> = ({ ok: true } & T) | { ok: false; error: string };

const SESSION_EXPIRED = "セッションが切れました。ログインし直してください。";

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof InstagramApiError) return error.message;
  return error instanceof Error ? error.message : fallback;
}

/** 呼び出し元のサイトのURL(バックグラウンド関数の起動先)。Netlifyのプロキシ越しでも、公開のホスト名になる。 */
async function requestOrigin(): Promise<string> {
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host");
  const proto = h.get("x-forwarded-proto") ?? "https";
  return `${proto}://${host}`;
}

// ─── 作成 ───────────────────────────────────────────────────────────────

const kindSchema = z.enum(REEL_KINDS);

/** 元の投稿から、ストーリー・リールを作る(動画は、このあと renderReelPagesAction → startReelVideoAction で作る)。 */
export async function createReelAction(postId: string, kind: string): Promise<ActionResult<{ id: string; sceneCount: number }>> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const parsedKind = kindSchema.safeParse(kind);
  if (!parsedKind.success) return { ok: false, error: "種別(ストーリー・リール)が正しくありません。" };
  try {
    return { ok: true, ...(await createReel(String(postId), { kind: parsedKind.data })) };
  } catch (error) {
    console.error("[instagram-reel] 動画の作成に失敗しました:", error);
    return { ok: false, error: errorMessage(error, "作成できませんでした。") };
  }
}

/** このリールの、動画づくりに必要なシーンの数を返す(動画を作り直すときに、画面が使う)。 */
export async function getReelSceneCountAction(id: string): Promise<ActionResult<{ sceneCount: number }>> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  try {
    const { loadReelTarget } = await import("@/lib/instagram/reel/target");
    return { ok: true, sceneCount: (await loadReelTarget(String(id))).sceneCount };
  } catch (error) {
    return { ok: false, error: errorMessage(error, "リールの情報を読み取れませんでした。") };
  }
}

const pagesSchema = z.object({ id: z.string().min(1).max(100), from: z.number().int().min(0).max(20), count: z.number().int().min(1).max(10) });

/** 部品の画像の一部(from から count 枚。0始まり)を描いて保存する。画面が、数枚ずつ、並行して呼び出す。 */
export async function renderReelPagesAction(input: z.input<typeof pagesSchema>): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const parsed = pagesSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "描く部品の指定が正しくありません。" };
  const startedAt = Date.now();
  try {
    await renderReelPages(parsed.data.id, parsed.data.from, parsed.data.count);
    console.log(`[instagram-reel] 部品の画像を描きました(${parsed.data.from}〜+${parsed.data.count}枚, ${Date.now() - startedAt}ms)`);
    return { ok: true };
  } catch (error) {
    console.error("[instagram-reel] 部品の画像の描画に失敗しました:", error);
    return { ok: false, error: errorMessage(error, "部品の画像を作れませんでした。") };
  }
}

/**
 * 部品の画像が揃ったことを記録して、動画の組み立てを始める。
 * 本番ではNetlifyのバックグラウンド関数(最大15分)で、ローカルではこのサーバーの中で組み立てる。完成は、画面が状態を読み直して知る。
 */
export async function startReelVideoAction(id: string): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const reelId = String(id);
  try {
    await startVideoBuild(reelId);
    if (isNetlifyMode()) {
      try {
        await triggerReelBackground(reelId, "build", await requestOrigin());
      } catch (error) {
        console.error("[instagram-reel] 動画の組み立ての起動に失敗しました:", error);
        await failVideoBuild(reelId, "動画の組み立てを始められませんでした。時間をおいて、もう一度お試しください。");
        return { ok: false, error: "動画の組み立てを始められませんでした。時間をおいて、もう一度お試しください。" };
      }
    } else {
      after(() => executeVideoBuild(reelId));
    }
    return { ok: true };
  } catch (error) {
    console.error("[instagram-reel] 動画の作成の開始に失敗しました:", error);
    return { ok: false, error: errorMessage(error, "動画の作成を始められませんでした。") };
  }
}

export async function saveReelCaptionAction(input: { id: string; caption: string }): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  try {
    await saveReelCaption(String(input.id), String(input.caption ?? ""));
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error, "保存に失敗しました。") };
  }
}

// ─── 承認・投稿 ─────────────────────────────────────────────────────────

const idsSchema = z.array(z.string().min(1).max(100)).min(1).max(100);

/** 承認する。投稿日時は、設定の曜日・時間帯から自動で決まる(カルーセルと同じ枠を使う)。 */
export async function approveReelAction(ids: string[]): Promise<ActionResult<ApproveResult>> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const parsed = idsSchema.safeParse(ids);
  if (!parsed.success) return { ok: false, error: "対象が選ばれていません。" };
  try {
    return { ok: true, ...(await approveReels(parsed.data)) };
  } catch (error) {
    console.error("[instagram-reel] 承認に失敗しました:", error);
    return { ok: false, error: errorMessage(error, "承認に失敗しました。") };
  }
}

export async function unapproveReelAction(id: string): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  return (await unapproveReel(String(id))) ? { ok: true } : { ok: false, error: "承認済みのリールだけ、取り消せます(投稿が始まっていないか確認してください)。" };
}

export async function skipReelAction(id: string): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  await skipReel(String(id));
  return { ok: true };
}

export async function deleteReelAction(id: string): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  return (await deleteReel(String(id))) ? { ok: true } : { ok: false, error: "投稿済み・投稿中のリールは削除できません。" };
}

/** 投稿予定の日時を変える。値は日本時間の "yyyy-MM-ddTHH:mm"。 */
export async function rescheduleReelAction(input: { id: string; scheduledAt: string }): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const date = fromJstInputValue(String(input.scheduledAt ?? ""));
  if (!date) return { ok: false, error: "日時の形式が正しくありません。" };
  return (await rescheduleReel(String(input.id), date)) ? { ok: true } : { ok: false, error: "承認済みのリールだけ、日時を変えられます。" };
}

/** エラーになったリールを、もう一度投稿する(すぐに、次の自動実行で投稿される)。 */
export async function retryReelAction(id: string): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  return (await retryReel(String(id))) ? { ok: true } : { ok: false, error: "エラーのリールだけ、再試行できます。" };
}

/** 投稿済みのリールを下書きに戻す(Instagram側で削除したあとに、もう一度使うため)。 */
export async function revertReelToDraftAction(id: string): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  return (await revertReelToDraft(String(id))) ? { ok: true } : { ok: false, error: "投稿済みのリールだけ、下書きに戻せます。" };
}

/**
 * 承認済み(未承認なら承認して)のリールを、予定を待たずに、いますぐ投稿する。
 * Instagramの動画の処理は数分かかることがあるため、バックグラウンドで投稿する。結果は、一覧の状態(投稿中→投稿済み)で確認する。
 */
export async function publishReelNowAction(id: string): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const reelId = String(id);
  try {
    const reel = await prisma.instagramReel.findUnique({ where: { id: reelId }, select: { status: true } });
    if (!reel) return { ok: false, error: "リールが見つかりませんでした。" };
    if (reel.status === "draft" || reel.status === "skipped") {
      const approved = await approveReels([reelId]);
      if (approved.approved === 0) return { ok: false, error: approved.rejected[0]?.reason ?? "承認できませんでした。" };
    } else if (reel.status === "error") {
      await retryReel(reelId);
    }
    // 予定の日時を「いま」にして、投稿を始める(関数の中で、「投稿中」にして確保する)
    const ready = await prisma.instagramReel.updateMany({ where: { id: reelId, status: "approved" }, data: { scheduledAt: new Date() } });
    if (ready.count === 0) return { ok: false, error: "このリールは、いま投稿できる状態ではありません。" };
    if (isNetlifyMode()) {
      await triggerReelBackground(reelId, "publish", await requestOrigin());
    } else {
      after(async () => {
        console.log("[instagram-reel] 投稿の結果:", JSON.stringify(await publishReel(reelId, 10 * 60 * 1000)));
      });
    }
    return { ok: true };
  } catch (error) {
    console.error("[instagram-reel] 今すぐ投稿に失敗しました:", error);
    return { ok: false, error: errorMessage(error, "投稿を始められませんでした。") };
  }
}

// ─── 自動作成の設定 ─────────────────────────────────────────────────────

const delaySchema = z.number().int().min(REEL_DELAY_HOURS_MIN).max(REEL_DELAY_HOURS_MAX);
const autoSettingsSchema = z.object({
  story: z.object({ auto: z.boolean(), delayHours: delaySchema }),
  reel: z.object({ auto: z.boolean(), delayHours: delaySchema, shareToFeed: z.boolean() }),
  bgm: z.boolean(),
});

export async function saveReelAutoSettingsAction(input: z.input<typeof autoSettingsSchema>): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const parsed = autoSettingsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: `設定の値が正しくありません(投稿までの時間は、${REEL_DELAY_HOURS_MIN}〜${REEL_DELAY_HOURS_MAX}時間の整数)。` };
  try {
    await saveReelAutoSettings(parsed.data);
    return { ok: true };
  } catch (error) {
    console.error("[instagram-reel] 自動作成の設定の保存に失敗しました:", error);
    return { ok: false, error: errorMessage(error, "保存に失敗しました。") };
  }
}
