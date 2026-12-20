"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { headers } from "next/headers";
import { getSessionUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { purgeCloudflareHtmlAfterResponse } from "@/lib/revalidateSite";
import { applyProposal, rejectProposal, revertProposal } from "@/lib/ops/optimize/apply";
import { isOptimizeMode, updateOptimizeSettings } from "@/lib/ops/optimize/settings";
import { dismissGrowthPlan } from "@/lib/ops/growth/overview";
import { applyGrowthOps, revertGrowthOps, type GrowthApplyResult } from "@/lib/ops/growth/apply";
import { saveGrowthWeeklyCount, validateGrowthWeeklyCount } from "@/lib/ops/growth/run";
import { createCollectRun, RunAlreadyActiveError } from "@/lib/ops/collect";
import { dispatchCollectRun } from "@/lib/ops/start";
import { registerCommands } from "@/lib/ops/discord/api";
import { COMMAND_DEFINITIONS } from "@/lib/ops/discord/commands";
import { readDiscordConfig } from "@/lib/ops/discord/config";
import { sendTestMessage, sendWeeklyReportNow, type SendOutcome } from "@/lib/ops/discord/notify";

type ActionResult = { ok: true } | { ok: false; error: string };

const SESSION_EXPIRED = "セッションが切れました。ログインし直してください。";
/** 画面から選べる取り込み日数(Search Consoleは約16か月分、GA4は長期分を取れるが、まずは3か月まで) */
const ALLOWED_DAYS = [7, 28, 90] as const;

/** Search Console・GA4の数字を取り込む。重い処理なので、ここでは実行を依頼するだけで、すぐに戻る。 */
export async function startCollectAction(input: { days: number }): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const days = ALLOWED_DAYS.find((d) => d === input.days);
  if (!days) return { ok: false, error: "取り込む日数が正しくありません。" };

  let run;
  try {
    run = await createCollectRun({ days, trigger: "manual" });
  } catch (error) {
    if (error instanceof RunAlreadyActiveError) return { ok: false, error: error.message };
    throw error;
  }

  const headerList = await headers();
  const host = headerList.get("x-forwarded-host") ?? headerList.get("host");
  const proto = headerList.get("x-forwarded-proto") ?? "https";
  try {
    await dispatchCollectRun(run.id, { origin: `${proto}://${host}`, runLocal: (task) => after(task) });
  } catch (error) {
    console.error("[ops] 取り込みの起動に失敗しました:", error);
    await prisma.opsRun.update({
      where: { id: run.id },
      data: { status: "error", errorMessage: "バックグラウンド処理を開始できませんでした。", finishedAt: new Date() },
    });
    return { ok: false, error: "取り込みを開始できませんでした。時間をおいてもう一度お試しください。" };
  }
  return { ok: true };
}

// ─── Discord ────────────────────────────────────────────────────────────────

type DiscordActionResult = { ok: true; message: string } | { ok: false; error: string };

function describeOutcome(outcome: SendOutcome): DiscordActionResult {
  switch (outcome.status) {
    case "sent":
      return { ok: true, message: "Discordへ送りました。チャンネルを確認してください。" };
    case "duplicate":
      return { ok: true, message: "すでに送信済みです。" };
    case "skipped":
      return { ok: false, error: outcome.reason };
    case "failed":
      return { ok: false, error: outcome.error };
  }
}

/** 週次レポートの送り先に、テストメッセージを送る(ボットのトークン・チャンネルID・投稿権限の確認用)。 */
export async function sendDiscordTestAction(): Promise<DiscordActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  return describeOutcome(await sendTestMessage());
}

/** 直近7日の週次レポートを、今すぐ送る(週1回の自動送信とは別。何度でも送れる)。 */
export async function sendWeeklyReportNowAction(): Promise<DiscordActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  return describeOutcome(await sendWeeklyReportNow());
}

/** スラッシュコマンド(/status など)をDiscordに登録する。コマンドを増やしたときも、これで反映する。 */
export async function registerDiscordCommandsAction(): Promise<DiscordActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  try {
    await registerCommands(readDiscordConfig(), [...COMMAND_DEFINITIONS]);
    return { ok: true, message: `コマンドを登録しました(${COMMAND_DEFINITIONS.map((c) => `/${c.name}`).join(" ")})。` };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

// ─── タイトル・メタの最適化 ───────────────────────────────────────────────

/** 動作(シャドー / 承認制 / 自動)と、1週間の上限を保存する。 */
export async function saveOptimizeSettingsAction(input: { mode: string; weeklyCap: number }): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  if (!isOptimizeMode(input.mode)) return { ok: false, error: "動作の指定が正しくありません。" };
  try {
    await updateOptimizeSettings({ mode: input.mode, weeklyCap: input.weeklyCap });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "保存できませんでした。" };
  }
  revalidatePath("/admin/ops");
  return { ok: true };
}

/** 変更案の適用・却下・元に戻す。記事に書き込むのは、metaTitle と metaDescription だけ。 */
export async function proposalAction(input: { id: string; action: "apply" | "reject" | "revert" }): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  if (typeof input.id !== "string" || !input.id) return { ok: false, error: "案の指定が正しくありません。" };
  const result =
    input.action === "apply" ? await applyProposal(input.id, "admin") : input.action === "reject" ? await rejectProposal(input.id) : input.action === "revert" ? await revertProposal(input.id) : null;
  if (!result) return { ok: false, error: "操作の指定が正しくありません。" };
  revalidatePath("/admin/ops");
  if (result.ok && input.action !== "reject") purgeCloudflareHtmlAfterResponse();
  return result;
}

// ─── 成長のための改善プラン ──────────────────────────────────────────────────

/** 改善プランを「見送り」にする(記事は変更しない)。 */
export async function dismissGrowthAction(input: { id: string }): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  if (typeof input.id !== "string" || !input.id) return { ok: false, error: "操作の指定が正しくありません。" };
  const changed = await dismissGrowthPlan(input.id);
  if (!changed) return { ok: false, error: "このプランは、すでに処理済みか、見つかりませんでした。" };
  revalidatePath("/admin/ops");
  return { ok: true };
}

type GrowthEditResult = { ok: true; applied: number; skipped: string[] } | { ok: false; error: string };

function toEditResult(result: GrowthApplyResult | { error: string }): GrowthEditResult {
  if ("error" in result) return { ok: false, error: result.error };
  return { ok: true, applied: result.applied, skipped: result.skipped.map((s) => s.reason) };
}

/** 選んだ編集案を、記事の本文へ反映する(1件ずつ、いまの本文に対して適用する)。 */
export async function applyGrowthAction(input: { id: string; opIds: string[] }): Promise<GrowthEditResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  if (typeof input.id !== "string" || !input.id || !Array.isArray(input.opIds) || input.opIds.length === 0) return { ok: false, error: "反映する編集を選んでください。" };
  const result = await applyGrowthOps(input.id, input.opIds.filter((x) => typeof x === "string"));
  revalidatePath("/admin/ops");
  if (!("error" in result) && result.applied > 0) purgeCloudflareHtmlAfterResponse();
  return toEditResult(result);
}

/** 反映した編集を、元に戻す(反映した内容が、本文にそのまま残っているものだけ)。 */
export async function revertGrowthAction(input: { id: string; opIds: string[] }): Promise<GrowthEditResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  if (typeof input.id !== "string" || !input.id || !Array.isArray(input.opIds) || input.opIds.length === 0) return { ok: false, error: "元に戻す編集を選んでください。" };
  const result = await revertGrowthOps(input.id, input.opIds.filter((x) => typeof x === "string"));
  revalidatePath("/admin/ops");
  if (!("error" in result) && result.applied > 0) purgeCloudflareHtmlAfterResponse();
  return toEditResult(result);
}

/** 改善プランを、1週間(直近7日)に作る数を保存する(0なら作らない)。 */
export async function saveGrowthCountAction(input: { count: number }): Promise<ActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const invalid = validateGrowthWeeklyCount(input.count);
  if (invalid) return { ok: false, error: invalid };
  await saveGrowthWeeklyCount(input.count);
  revalidatePath("/admin/ops");
  return { ok: true };
}
