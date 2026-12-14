"use server";

import { revalidatePath } from "next/cache";
import { getSessionUser } from "@/lib/auth";
import { describeAiError } from "@/lib/ai/provider";
import { describeActions, executeAssistantAction, type ActionCard } from "@/lib/ops/assistant/actions";
import { askAssistant, validAction, MAX_QUESTION_CHARS, type ChatTurn } from "@/lib/ops/assistant/ask";
import { purgeCloudflareHtmlAfterResponse } from "@/lib/revalidateSite";

// 管理画面のチャット(運用アシスタント)のサーバー側。質問への答えと、提案された操作を返す。
// 操作は、ここでは実行しない(画面で人がボタンを押したときに、runChatActionAction が、もう一度検証してから実行する)。

const SESSION_EXPIRED = "セッションが切れました。ログインし直してください。";

export type ChatReply = { ok: true; answer: string; cards: ActionCard[]; notes: string[] } | { ok: false; error: string };
export type ChatActionResult = { ok: true; message: string } | { ok: false; error: string };

function cleanHistory(value: unknown): ChatTurn[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((t): ChatTurn | null => {
      const turn = t as { role?: unknown; text?: unknown };
      return (turn.role === "user" || turn.role === "assistant") && typeof turn.text === "string" ? { role: turn.role, text: turn.text.slice(0, 1500) } : null;
    })
    .filter((t): t is ChatTurn => t !== null)
    .slice(-6);
}

export async function askChatAction(input: { question: string; history: unknown }): Promise<ChatReply> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const question = typeof input.question === "string" ? input.question.trim() : "";
  if (!question) return { ok: false, error: "質問を入力してください。" };
  if (question.length > MAX_QUESTION_CHARS) return { ok: false, error: `質問は${MAX_QUESTION_CHARS}文字以内にしてください。` };
  try {
    const reply = await askAssistant({ question, history: cleanHistory(input.history) });
    const { cards, notes } = await describeActions(reply.actions);
    return { ok: true, answer: reply.answer, cards, notes };
  } catch (error) {
    console.error("[ops] チャットの回答に失敗しました:", error);
    return { ok: false, error: `答えを作れませんでした: ${describeAiError(error)}` };
  }
}

export async function runChatActionAction(input: { action: unknown }): Promise<ChatActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const action = validAction(input.action);
  if (!action) return { ok: false, error: "操作の指定が正しくありません。" };
  try {
    const result = await executeAssistantAction(action);
    revalidatePath("/admin/ops");
    if (result.ok && (action.type === "apply" || action.type === "revert")) purgeCloudflareHtmlAfterResponse();
    return result;
  } catch (error) {
    console.error("[ops] チャットの操作に失敗しました:", error);
    return { ok: false, error: `操作を実行できませんでした: ${describeAiError(error)}` };
  }
}
