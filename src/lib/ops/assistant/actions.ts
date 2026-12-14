import { prisma } from "@/lib/prisma";
import { applyProposal, rejectProposal, revertProposal } from "../optimize/apply";
import type { GenerateText } from "../optimize/generate";
import { proposeForArticleQuery, resolveArticle } from "../optimize/propose";
import { MAX_WEEKLY_CAP, MIN_WEEKLY_CAP, MODE_LABEL, loadOptimizeSettings, updateOptimizeSettings } from "../optimize/settings";
import type { AssistantAction } from "./ask";

// アシスタントが提案した操作の、検証と実行。AIの出力は信用せず、実行の直前にも、記事・案が実在して、いまその操作ができる状態かを確かめる。

export interface ActionCard {
  action: AssistantAction;
  /** 画面に出す、操作の説明(実在する記事・案の名前を含む) */
  label: string;
}

export type ActionOutcome = { ok: true; message: string } | { ok: false; error: string };

/** 提案された操作を検証し、実行できるものだけを、説明つきで返す。できないものは、理由を notes に入れる。 */
export async function describeActions(actions: AssistantAction[]): Promise<{ cards: ActionCard[]; notes: string[] }> {
  const cards: ActionCard[] = [];
  const notes: string[] = [];
  const settings = await loadOptimizeSettings();
  for (const action of actions) {
    switch (action.type) {
      case "propose": {
        const article = await resolveArticle(action.article);
        if (article.ok) cards.push({ action: { type: "propose", article: article.slug }, label: `「${article.title}」のタイトル・メタディスクリプションの案を作る` });
        else notes.push(article.error);
        break;
      }
      case "set_mode":
        if (action.mode === settings.mode) notes.push(`最適化の動作は、すでに「${MODE_LABEL[action.mode]}」です。`);
        else cards.push({ action, label: `最適化の動作を「${MODE_LABEL[action.mode]}」に切り替える` });
        break;
      case "set_cap":
        if (action.weeklyCap < MIN_WEEKLY_CAP || action.weeklyCap > MAX_WEEKLY_CAP) notes.push(`1週間の上限は、${MIN_WEEKLY_CAP}〜${MAX_WEEKLY_CAP}で指定してください。`);
        else if (action.weeklyCap === settings.weeklyCap) notes.push(`1週間の上限は、すでに${settings.weeklyCap}件です。`);
        else cards.push({ action, label: `1週間の案の上限を${settings.weeklyCap}件から${action.weeklyCap}件に変える` });
        break;
      case "pause":
        if (settings.paused) notes.push("すでに一時停止中です。");
        else cards.push({ action, label: "自動の変更を一時停止する" });
        break;
      case "resume":
        if (!settings.paused) notes.push("一時停止はしていません。");
        else cards.push({ action, label: "一時停止を解除する" });
        break;
      case "apply":
      case "reject":
      case "revert": {
        const proposal = await prisma.opsProposal.findUnique({ where: { id: action.proposalId }, include: { article: { select: { title: true } } } });
        const allowed = action.type === "revert" ? ["applied", "kept"] : ["pending", "shadow"];
        if (!proposal) notes.push("指定された案が見つかりません。");
        else if (!allowed.includes(proposal.status)) notes.push(`「${proposal.article.title}」の案は、いまその操作ができない状態です(${proposal.status})。`);
        else {
          const verb = action.type === "apply" ? "適用する(記事のタイトル・説明が変わります)" : action.type === "reject" ? "却下する" : "変更前に戻す";
          cards.push({ action, label: `「${proposal.article.title}」の案を${verb}` });
        }
        break;
      }
    }
  }
  return { cards, notes };
}

/** 操作を実行する。実行の直前に、もう一度、検証する(画面を開いたまま状態が変わっていることがあるため)。 */
export async function executeAssistantAction(action: AssistantAction, options: { generate?: GenerateText } = {}): Promise<ActionOutcome> {
  const { cards, notes } = await describeActions([action]);
  if (cards.length === 0) return { ok: false, error: notes[0] ?? "この操作は実行できません。" };

  switch (action.type) {
    case "propose": {
      const settings = await loadOptimizeSettings();
      const result = await proposeForArticleQuery(action.article, { mode: settings.mode, generate: options.generate });
      return result.ok ? { ok: true, message: result.message } : { ok: false, error: result.error };
    }
    case "set_mode":
      await updateOptimizeSettings({ mode: action.mode });
      return { ok: true, message: `最適化の動作を「${MODE_LABEL[action.mode]}」に切り替えました。` };
    case "set_cap":
      await updateOptimizeSettings({ weeklyCap: action.weeklyCap });
      return { ok: true, message: `1週間の案の上限を${action.weeklyCap}件にしました。` };
    case "pause":
    case "resume": {
      const paused = action.type === "pause";
      await prisma.opsSetting.upsert({ where: { id: "default" }, update: { paused }, create: { id: "default", paused } });
      return { ok: true, message: paused ? "自動の変更を一時停止しました。" : "一時停止を解除しました。" };
    }
    case "apply":
    case "reject":
    case "revert": {
      const result = action.type === "apply" ? await applyProposal(action.proposalId, "admin") : action.type === "reject" ? await rejectProposal(action.proposalId) : await revertProposal(action.proposalId);
      if (!result.ok) return { ok: false, error: result.error };
      return { ok: true, message: action.type === "apply" ? "適用しました。" : action.type === "reject" ? "却下しました。" : "元に戻しました。" };
    }
  }
}
