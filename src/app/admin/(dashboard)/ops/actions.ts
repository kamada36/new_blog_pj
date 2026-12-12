"use server";

import { after } from "next/server";
import { headers } from "next/headers";
import { getSessionUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { createCollectRun, RunAlreadyActiveError } from "@/lib/ops/collect";
import { dispatchCollectRun } from "@/lib/ops/start";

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
