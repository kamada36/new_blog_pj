import { prisma } from "@/lib/prisma";
import { contentPath } from "@/lib/slug";
import type { DiscordConfig } from "./config";
import { clip, enforceLimits, FLAG_EPHEMERAL, FLAG_SILENT, type DiscordMessage } from "./messages";
import { sendOnce, siteBaseUrl, type SendOutcome } from "./notify";

// 承認待ちの案(タイトル・メタの変更案)を、承認・却下のボタンつきでDiscordへ送る。
// ボタンの押下は、Interactions Endpoint(interactions.ts)が受け取り、バックグラウンドで適用・却下して、メッセージを書き換える。
// custom_id は "opt:<apply|reject|revert>:<案のid>"(100文字以内)。

const COLOR_INFO = 0x3b82f6;
const BUTTON_PRIMARY_SUCCESS = 3;
const BUTTON_DANGER = 4;
const BUTTON_LINK = 5;

export type ComponentAction = "apply" | "reject" | "revert";

export function parseCustomId(customId: unknown): { action: ComponentAction; proposalId: string } | null {
  if (typeof customId !== "string") return null;
  const match = customId.match(/^opt:(apply|reject|revert):([A-Za-z0-9_-]{1,60})$/);
  return match ? { action: match[1] as ComponentAction, proposalId: match[2] } : null;
}

export interface ApprovalInput {
  id: string;
  title: string;
  slug: string;
  changesTitle: boolean;
  changesDescription: boolean;
  beforeTitle: string;
  afterTitle: string;
  beforeDescription: string;
  afterDescription: string;
  opportunity: number | null;
  queries: string[];
}

export function buildApprovalMessage(input: ApprovalInput, siteUrl: string): DiscordMessage {
  const fields: { name: string; value: string }[] = [];
  if (input.changesTitle) fields.push({ name: "タイトル", value: `~~${clip(input.beforeTitle || input.title, 120)}~~\n**${clip(input.afterTitle, 200)}**` });
  if (input.changesDescription) fields.push({ name: "メタディスクリプション", value: `${input.beforeDescription ? `~~${clip(input.beforeDescription, 200)}~~\n` : ""}${clip(input.afterDescription, 400)}` });
  const meta = [input.opportunity !== null ? `見込み +${input.opportunity}クリック/28日` : null, input.queries.length ? `主なクエリ: ${input.queries.join(" / ")}` : null].filter(Boolean).join("\n");
  return enforceLimits({
    embeds: [{ title: "📝 タイトル・メタの変更案(承認待ち)", url: `${siteUrl}${contentPath(input.slug)}`, description: `**${clip(input.title, 80)}**${meta ? `\n${meta}` : ""}`, color: COLOR_INFO, fields }],
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: BUTTON_PRIMARY_SUCCESS, label: "承認して適用", custom_id: `opt:apply:${input.id}` },
          { type: 2, style: BUTTON_DANGER, label: "却下", custom_id: `opt:reject:${input.id}` },
          { type: 2, style: BUTTON_LINK, label: "管理画面で見る", url: `${siteUrl}/admin/ops/` },
        ],
      },
    ],
    flags: FLAG_SILENT,
  });
}

/** 承認待ちの案を、まだ送っていなければ送る(案ごとに1回まで)。送った件数を返す。 */
export async function sendApprovalRequests(proposalIds: string[], config: DiscordConfig): Promise<SendOutcome[]> {
  if (proposalIds.length === 0) return [];
  const rows = await prisma.opsProposal.findMany({ where: { id: { in: proposalIds }, status: "pending" }, include: { article: { select: { title: true, slug: true } } } });
  const siteUrl = siteBaseUrl();
  const outcomes: SendOutcome[] = [];
  for (const p of rows) {
    const reason = (p.reason ?? {}) as { opportunity?: number; queries?: { query: string; position: number }[] };
    const message = buildApprovalMessage(
      {
        id: p.id,
        title: p.article.title,
        slug: p.article.slug,
        changesTitle: p.changesTitle,
        changesDescription: p.changesDescription,
        beforeTitle: p.beforeMetaTitle,
        afterTitle: p.afterMetaTitle,
        beforeDescription: p.beforeMetaDescription,
        afterDescription: p.afterMetaDescription,
        opportunity: typeof reason.opportunity === "number" ? reason.opportunity : null,
        queries: (reason.queries ?? []).slice(0, 3).map((q) => `${q.query}(${q.position.toFixed(1)}位)`),
      },
      siteUrl
    );
    outcomes.push(await sendOnce({ key: `opt-approval:${p.id}`, kind: "approval", channel: "approval", message, config }));
  }
  return outcomes;
}

/** ボタンを押したあとの、元のメッセージの書き換え(ボタンを消して、結果を一行で添える)。 */
export function buildComponentResult(ok: boolean, text: string): DiscordMessage {
  return { content: `${ok ? "✅" : "⚠️"} ${text}`, components: [], allowed_mentions: { parse: [] } };
}

/** `/ask` の返信。操作の提案があれば、管理画面のチャットへのリンクを添える(Discordからは実行しない)。 */
export function buildAskReply(answer: string, suggestions: string[], notes: string[], siteUrl: string): DiscordMessage {
  const extra = [
    suggestions.length ? `**提案された操作**(管理画面のチャットで、確認して実行できます)\n${suggestions.map((s) => `• ${s}`).join("\n")}` : "",
    notes.length ? notes.map((n) => `※ ${n}`).join("\n") : "",
  ].filter(Boolean);
  return enforceLimits({
    embeds: [{ title: "💬 運用アシスタント", description: [clip(answer, 3000), ...extra].join("\n\n"), color: COLOR_INFO }],
    components: suggestions.length ? [{ type: 1, components: [{ type: 2, style: BUTTON_LINK, label: "管理画面のチャットを開く", url: `${siteUrl}/admin/ops/chat/` }] }] : undefined,
    flags: FLAG_EPHEMERAL,
  });
}
